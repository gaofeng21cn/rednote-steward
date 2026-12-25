#!/usr/bin/env node
// Synthetic browser adapter for controller behavior tests. No network access.
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
const args = process.argv.slice(2);
const command = args[1];
const option = key => args[args.indexOf(key) + 1];
const imagePaths = value => {
  const text = String(value ?? '').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split(',').filter(Boolean);
};
const file = process.env.FAKE_OPENCLI_STATE;
let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { notes: [], writes: 0 };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const output = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const progress = (phase, detail) => {
  if (process.env.XHS_OPS_PROGRESS === '1') process.stderr.write(`@@REDNOTE_PROGRESS@@${JSON.stringify({ phase, detail })}\n`);
};
if (args[0] === 'profile' && command === 'list') {
  const rows = state.profiles || [
    { contextId: 'demo-profile', connected: true },
    { contextId: 'second-profile', connected: true },
  ];
  process.stdout.write(rows.map(p => `  ${p.contextId} — ${p.connected ? 'connected' : 'disconnected'}`).join('\n') + '\n');
}
else if (command === 'steward-account') output([{ logged_in: true, userId: process.env.FAKE_USER_ID ||
  (process.env.FAKE_USER_ID_BY_PROFILE && process.env.OPENCLI_PROFILE === 'second-profile' ? 'demo-user-002' : 'demo-user-001'), username: 'Example creator', identitySource: 'fixture' }]);
else if (command === 'inventory') output(state.notes.map(note => ({ id: note.noteId, title: note.title })));
else if (command === 'steward-read-note') {
  if (process.env.FAKE_REQUIRE_VIDEO_READ === '1' && option('--note-type') !== 'video') {
    process.stderr.write('The synthetic video note requires the video editor\n'); process.exit(1);
  }
  if (process.env.FAKE_READ_LOG) fs.appendFileSync(process.env.FAKE_READ_LOG, `${args[2]}\n`);
  if (process.env.FAKE_READ_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_READ_DELAY)));
  output(state.notes.filter(note => note.noteId === args[2]).map(note => {
    if (!args.includes('--cover-hash') || !process.env.FAKE_COVER_FILE) return note;
    const bytes = fs.readFileSync(process.env.FAKE_COVER_FILE);
    return { ...note, coverContent: { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length } };
  }));
}
else if (command === 'drafts') {
  const draftType = args.includes('--type') ? option('--type') : 'image';
  const rows = (state.drafts || []).filter(d => !draftType || d.type === draftType);
  output(rows);
}
else if (command === 'draft-delete') {
  const id = args[2];
  const draftType = args.includes('--type') ? option('--type') : 'image';
  const drafts = state.drafts || [];
  const target = drafts.find(d => String(d.id) === String(id) && (!draftType || d.type === draftType));
  if (!target) {
    process.stderr.write(`Draft ${id} not found\n`);
    process.exit(1);
  }
  if (!args.includes('--execute')) {
    output([{ status: 'dry-run', id: target.id, type: target.type }]);
    process.exit(0);
  }
  state.drafts = drafts.filter(d => !(String(d.id) === String(id) && (!draftType || d.type === draftType)));
  save();
  output([{ status: 'deleted', deleted: true, id: target.id, type: target.type }]);
}
else if (command === 'creator-notes-summary') output([{ id: '000000000000000000000001', title: 'Example', views: 500, collects: 2, comments: 7 }]);
else if (['steward-publish','edit-note'].includes(command)) {
  if (command === 'edit-note') {
    const existingForBaseline = (state.notes || []).find(n => n.noteId === args[2]);
    if (existingForBaseline && (
      !(args.includes('--images') && existingForBaseline.mediaType === 'video')
      && !((args.includes('--video') || args.includes('--cover')) && existingForBaseline.mediaType === 'image')
    )) {
      progress('selected', { kind: 'edit', noteId: args[2], baselineNote: existingForBaseline });
    }
  }
  if (process.env.FAKE_MODE === 'typed-error') {
    output({ error: { code: 'selector_drift', message: 'Synthetic publish control changed' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'daily-quota') {
    output({ error: { code: 'daily_quota_exceeded', message: '今日发布数达到上限 (-14000)' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'captcha') {
    output({ error: { code: 'verification_required', message: '安全验证 captcha required' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'cover-preview-mismatch') {
    output({ error: { code: 'cover_preview_mismatch', message: 'The selected cover preview differs from the approved image (SSIM 0.86)' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'deleted-manuscript') {
    output({ error: { code: 'deleted_manuscript_requires_republish', message: 'deleted_manuscript_requires_republish: 此笔记原稿不存在，必须重新发布' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'deleted-original-content-raw') {
    output({ error: { code: 'adapter_failed', message: '原内容已删除' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'deleted-draft-note-unavailable-9129') {
    output({ error: { code: 'adapter_failed', message: '发布失败，此草稿原笔记不可用，请重新创建 (code=-9129)' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'security-rate-limit-300013') {
    output({ error: { code: 'SECURITY_RATE_LIMIT_300013', message: 'security_rate_limit_300013: website-login/error?error_code=300013' } });
    process.exit(1);
  }
  if (process.env.FAKE_MODE === 'note-edit-cap-100024') {
    output({ error: { code: 'note_edit_cap_100024', message: 'note_edit_cap_100024: 修改次数已达上限，不可继续修改 (code=100024)' } });
    process.exit(1);
  }
  if (command === 'edit-note') {
    const existing = (state.notes || []).find(n => n.noteId === args[2]);
    if (existing && args.includes('--images') && existing.mediaType === 'video') {
      output({ error: { code: 'media_kind_mismatch', message: 'media_kind_mismatch: Video notes cannot replace media with images' } });
      process.exit(1);
    }
    if (existing && (args.includes('--video') || args.includes('--cover')) && existing.mediaType === 'image') {
      output({ error: { code: 'media_kind_mismatch', message: 'media_kind_mismatch: Video replacement and custom covers require an existing video note' } });
      process.exit(1);
    }
    if (process.env.FAKE_FAIL_NOTE_ID && args[2] === process.env.FAKE_FAIL_NOTE_ID) {
      output({ error: { code: 'selector_drift', message: 'Synthetic note-specific failure' } });
      process.exit(1);
    }
  }
  if (process.env.XHS_OPS_PROGRESS === '1') process.stderr.write('@@REDNOTE_PROGRESS@@{"phase":"prepared","detail":{"mediaReady":true}}\n');
  if (args.includes('--prepare-only')) {
    output([{ status: 'prepared', submitted: false, snapshot: { title: option('--title') }, recovery: { persistedDraftVerified: false } }]);
    process.exit(0);
  }
  if (process.env.XHS_OPS_PROGRESS === '1') process.stderr.write('@@REDNOTE_PROGRESS@@{"phase":"submit_attempted"}\n');
  if (process.env.FAKE_PUBLISH_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_PUBLISH_DELAY)));
  // Reload after the delay so concurrent writes become visible to the test.
  state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : state;
  if (command === 'edit-note' && args.includes('--cover') && !args.includes('--video')) {
    const id = args[2];
    const previous = state.notes.find(note => note.noteId === id);
    const preCoverSource = previous?.cover?.url;
    progress('prepared', { kind: 'edit', noteId: id, stage: 'cover-and-copy', preCoverSource,
      cover: { previousSource: preCoverSource, selectionPending: true } });
    if (process.env.FAKE_MODE === 'cover-only-stage-only') {
      process.stderr.write('Connection lost before custom cover selection\n'); process.exit(1);
    }
    const selected = `https://example.invalid/custom-cover-${state.writes + 1}.jpg`;
    const cover = { preCoverSource, previousSource: preCoverSource, source: selected, confirmationClicked: true,
      selectionVerified: true, identityVerifiedAfterSave: false };
    if (process.env.FAKE_MODE !== 'cover-only-no-evidence') {
      progress('submit_attempted', { kind: 'edit', noteId: id, stage: 'cover-and-copy', cover });
    }
    const row = { ...previous, title: option('--title'), body: option('--content'),
      topics: option('--topics').split(',').filter(Boolean).map((name, i) => ({ id: `topic-${i + 1}`, name })),
      cover: process.env.FAKE_MODE === 'cover-only-keep-cover' ? previous.cover : { url: selected } };
    state.writes++;
    state.notes = [...state.notes.filter(note => note.noteId !== id), row]; save();
    if (['unknown-cover-only','cover-only-keep-cover','cover-only-no-evidence'].includes(process.env.FAKE_MODE)) {
      process.stderr.write('Connection lost after submission\n'); process.exit(1);
    }
    output([{ status: 'submitted', noteId: id, cover: { ...cover, identityVerifiedAfterSave: true } }]);
    process.exit(0);
  }
  state.writes++;
  const id = command === 'edit-note' ? args[2] : state.writes.toString(16).padStart(24, '0');
  const video = args.includes('--video');
  const previous = state.notes.find(note => note.noteId === id);
  const videoNote = video || (command === 'edit-note' && args.includes('--cover') && previous?.mediaType === 'video');
  const stagedCover = command === 'edit-note' && video && args.includes('--cover');
  const topics = option('--topics').split(',').filter(Boolean).map((name, i) => ({ id: `topic-${i + 1}`, name }));
  const row = { noteId: id, title: option('--title'), body: command === 'edit-note' ? option('--content') : args[2], topics,
    imageCount: args.includes('--images') ? imagePaths(option('--images')).length : videoNote ? 0 : 1,
    mediaType: videoNote ? 'video' : 'image', videoPresent: videoNote,
    video: video ? (process.env.FAKE_MODE === 'keep-video' ? previous?.video
      : { src: `https://example.invalid/video-${state.writes}.mp4`, duration: 65.13 })
      : videoNote ? previous?.video : null,
    cover: videoNote ? (stagedCover ? { url: `https://example.invalid/auto-cover-${state.writes}.jpg` }
      : args.includes('--cover')
      ? { url: `https://example.invalid/cover-${state.writes}.jpg` }
      : previous?.cover ?? { url: 'https://example.invalid/cover-original.jpg' }) : null,
    verification: { title: true, body: true, nativeTopics: true, imageCount: true } };
  state.notes = [...state.notes.filter(note => note.noteId !== id), row]; save();
  let preCoverSource = null;
  if (stagedCover) {
    preCoverSource = row.cover.url;
    progress('prepared', { kind: 'edit', noteId: id, stage: 'cover-and-copy', preCoverSource,
      cover: { previousSource: preCoverSource, selectionPending: true } });
    if (process.env.FAKE_MODE === 'video-stage-only') {
      process.stderr.write('Connection lost before custom cover selection\n'); process.exit(1);
    }
    const selected = `https://example.invalid/custom-cover-${state.writes}.jpg`;
    progress('submit_attempted', { kind: 'edit', noteId: id, stage: 'cover-and-copy', cover: {
      preCoverSource, previousSource: preCoverSource, source: selected, confirmationClicked: true,
      selectionVerified: true, identityVerifiedAfterSave: false } });
    state.writes++;
    if (process.env.FAKE_MODE !== 'keep-cover') row.cover = { url: selected };
    save();
  }

  if (['unknown','unknown-cover','keep-cover'].includes(process.env.FAKE_MODE)) { process.stderr.write('Connection lost after submission\n'); process.exitCode = 1; }
  else output([{ status: 'submitted', noteId: id,
    ...(process.env.FAKE_INLINE_SESSION === '1' && command === 'edit-note' ? { observedNote: row } : {}),
    cover: args.includes('--cover') ? {
      confirmationClicked: true,
      identityVerifiedAfterSave: true,
      previousSource: previous?.cover?.url,
      preCoverSource,
      source: row.cover?.url,
    } : null }]);
} else if (command === 'steward-boards') {
  const action = args[2] || 'list';
  const uid = option('--user-id');
  state.boards = state.boards || [];
  if (action === 'list') {
    output([{
      action: 'list',
      userId: uid,
      totalBoards: state.boards.length,
      publicBoards: state.boards.filter(b => b.privacy === 0),
      privateBoards: state.boards.filter(b => b.privacy === 1),
      boards: state.boards,
    }]);
  } else if (action === 'ensure') {
    const specsRaw = args.includes('--specs') ? JSON.parse(option('--specs')) : [{
      title: option('--title'),
      desc: args.includes('--desc') ? option('--desc') : '',
      privacy: (args.includes('--privacy') && option('--privacy') === 'private') ? 1 : 0,
      order: 1,
    }];
    const ensured = [];
    for (const [idx, sp] of specsRaw.entries()) {
      let hit = state.boards.find(b => b.name === sp.title || b.id === sp.boardId);
      const priv = sp.privacy === 1 || sp.privacy === 'private' ? 1 : 0;
      if (hit) {
        hit.name = sp.title;
        hit.desc = sp.desc || '';
        hit.privacy = priv;
        ensured.push({ ...sp, boardId: hit.id, created: false, order: sp.order ?? idx + 1 });
      } else {
        const created = { id: `board_${state.boards.length + 1}`, name: sp.title, desc: sp.desc || '', privacy: priv, total: 0, covers: 0, notes: [] };
        state.boards.push(created);
        ensured.push({ ...sp, boardId: created.id, created: true, order: sp.order ?? idx + 1 });
      }
    }
    save();
    output([{ action: 'ensure', userId: uid, ensured, unlistedActions: [], boards: state.boards }]);
  } else if (action === 'assign') {
    const target = option('--board');
    const hit = state.boards.find(b => b.id === target || b.name === target);
    if (!hit) { process.stderr.write(`Board not found: ${target}\n`); process.exit(1); }
    const noteIds = option('--notes').split(',').filter(Boolean);
    hit.notes = [...new Set([...(hit.notes || []), ...noteIds])];
    hit.total = hit.notes.length;
    save();
    output([{ action: 'assign', ok: true, userId: uid, boardId: hit.id, boardTitle: hit.name, assigned: noteIds, skipped: [], rateLimited: null }]);
  } else if (action === 'reorder') {
    const order = option('--order').split(',').filter(Boolean);
    const reordered = order.map(tok => state.boards.find(b => b.id === tok || b.name === tok)).filter(Boolean);
    state.boards = [...reordered, ...state.boards.filter(b => !reordered.includes(b))];
    save();
    output([{ action: 'reorder', userId: uid, reordered: reordered.map(b => ({ id: b.id, name: b.name })), boards: state.boards }]);
  }
} else if (command === 'steward-comments') {
  const action = args[2] || 'mentions';
  if (action === 'mentions') {
    output([{
      captured_at: '2026-12-21T00:00:00.000Z',
      raw_mentions_loaded: (state.mentions || []).length,
      owned_note_comments_count: (state.mentions || []).length,
      items: state.mentions || [],
    }]);
  } else if (action === 'verify') {
    const targets = JSON.parse(option('--targets-file'));
    const notes = targets.map(t => ({
      note_id: t.note_id,
      note_title: t.note_title || '',
      security_block: false,
      comments: Object.fromEntries((t.comment_ids || []).map(cid => [cid, {
        live: true,
        author: 'Reader A',
        text: (state.commentTexts && state.commentTexts[cid]) || 'Great explanation!',
        time: '1h ago',
        creator_replied: Boolean(state.repliedComments && state.repliedComments.includes(cid)),
      }])),
    }));
    output([{ action: 'verify', notes }]);
  } else if (action === 'reply') {
    const rawPlan = JSON.parse(option('--plan-file'));
    const items = Array.isArray(rawPlan) ? rawPlan : (rawPlan.items || []);
    const outFile = args.includes('--out-file') ? option('--out-file') : '';
    const receipts = [];
    state.repliedComments = state.repliedComments || [];
    for (const it of items) {
      const actualText = (state.commentTexts && state.commentTexts[it.comment_id]) || '';
      const matchedQuote = !actualText || actualText.includes(it.expected_snippet);
      const status = state.repliedComments.includes(it.comment_id)
        ? 'already_replied'
        : (matchedQuote ? 'verified' : 'failed');
      if (status === 'verified') state.repliedComments.push(it.comment_id);
      const rec = {
        label: it.label || `${it.note_id}:${it.comment_id}`,
        note_id: it.note_id,
        comment_id: it.comment_id,
        status,
        detail: matchedQuote ? { ok: true, replyCommentId: `rep_${it.comment_id}` } : { ok: false, reason: 'target_quote_mismatch' },
        at: '2026-12-21T00:00:00.000Z',
      };
      if (outFile) fs.appendFileSync(outFile, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
      receipts.push(rec);
    }
    save();
    output([{
      action: 'reply',
      ok: receipts.every(r => ['verified', 'already_replied'].includes(r.status)),
      total: receipts.length,
      verified: receipts.filter(r => r.status === 'verified').length,
      alreadyReplied: receipts.filter(r => r.status === 'already_replied').length,
      failed: receipts.filter(r => !['verified', 'already_replied'].includes(r.status)).length,
      receipts,
    }]);
  }
} else if (command === 'steward-collections') {
  const action = args[2] || 'list';
  const uid = option('--user-id');
  state.collections = state.collections || [];
  const withNotes = args.includes('--with-notes') && option('--with-notes') === 'true';
  const serializeCol = c => ({
    id: c.id,
    name: c.name,
    desc: c.desc || '',
    noteNum: (c.notes || []).length,
    viewNum: c.viewNum || 0,
    type: c.type || 0,
    paid: c.paid || 0,
    shareLink: '',
    ...(withNotes ? { noteIds: [...(c.notes || [])], items: (c.notes || []).map(nid => ({ id: nid, title: '', type: 'normal', time: 0 })) } : {}),
  });
  if (action === 'list') {
    output([{
      action: 'list',
      ok: true,
      userId: uid,
      totalCollections: state.collections.length,
      collections: state.collections.map(serializeCol),
    }]);
  } else if (action === 'notes') {
    const target = option('--collection');
    const hit = state.collections.find(c => c.id === target || c.name === target);
    if (!hit) { process.stderr.write(`Collection not found: ${target}\n`); process.exit(1); }
    const noteIds = [...(hit.notes || [])];
    output([{
      action: 'notes',
      ok: true,
      userId: uid,
      collection: serializeCol(hit),
      items: noteIds.map(nid => ({ id: nid, title: '', type: 'normal', time: 0 })),
      noteIds,
      count: noteIds.length,
    }]);
  } else if (action === 'ensure') {
    const specsRaw = args.includes('--specs') ? JSON.parse(option('--specs')) : [{
      collectionId: args.includes('--collection-id') ? option('--collection-id') : '',
      legacyCollectionId: args.includes('--legacy-collection-id') ? option('--legacy-collection-id') : '',
      title: option('--title'),
      desc: args.includes('--desc') ? option('--desc') : '',
      order: 1,
    }];
    const matchedIds = new Set();
    const ensured = [];
    const sortedRev = specsRaw.map((sp, idx) => ({
      ...sp,
      key: sp.key || sp.id || sp.domainId || sp.title || `collection_${idx + 1}`,
      order: sp.order ?? idx + 1,
    })).sort((a, b) => b.order - a.order);
    for (const sp of sortedRev) {
      let hit = sp.collectionId ? state.collections.find(c => c.id === sp.collectionId && !matchedIds.has(c.id)) : null;
      if (!hit) hit = state.collections.find(c => c.name === sp.title && !matchedIds.has(c.id));
      if (!hit && sp.legacyCollectionId) hit = state.collections.find(c => c.id === sp.legacyCollectionId && !matchedIds.has(c.id));
      if (hit) {
        matchedIds.add(hit.id);
        const prevTitle = hit.name;
        const upgradedFromLegacy = Boolean(sp.legacyCollectionId && hit.id === sp.legacyCollectionId && prevTitle !== sp.title);
        const updated = hit.name !== sp.title || (hit.desc || '') !== (sp.desc || '');
        hit.name = sp.title;
        hit.desc = sp.desc || '';
        ensured.push({ ...sp, collectionId: hit.id, created: false, updated, upgradedFromLegacy, previousTitle: prevTitle });
      } else {
        const created = {
          id: `col_${(state.collections.length + 1).toString(16).padStart(20, '0')}`,
          name: sp.title,
          desc: sp.desc || '',
          type: 0,
          paid: 0,
          viewNum: 0,
          notes: [],
        };
        state.collections.unshift(created);
        matchedIds.add(created.id);
        ensured.push({ ...sp, collectionId: created.id, created: true, updated: false, upgradedFromLegacy: false, previousTitle: '' });
      }
    }
    const unlistedActions = [];
    if (args.includes('--delete-empty-unlisted') && option('--delete-empty-unlisted') === 'true') {
      const wantedTitles = new Set(specsRaw.map(s => s.title));
      const kept = [];
      for (const c of state.collections) {
        if (matchedIds.has(c.id) || wantedTitles.has(c.name) || c.paid === 1 || (c.notes || []).length > 0) {
          kept.push(c);
        } else {
          unlistedActions.push({ id: c.id, name: c.name, action: 'deleted_empty' });
        }
      }
      state.collections = kept;
    }
    ensured.sort((a, b) => a.order - b.order);
    save();
    output([{ action: 'ensure', ok: true, userId: uid, ensured, unlistedActions, collections: state.collections.map(serializeCol) }]);
  } else if (action === 'assign' || action === 'remove') {
    const applyOne = (token, noteIds) => {
      const hit = state.collections.find(c => c.id === token || c.name === token);
      if (!hit) { process.stderr.write(`Collection not found: ${token}\n`); process.exit(1); }
      hit.notes = hit.notes || [];
      if (action === 'assign') {
        for (const nid of noteIds) if (!hit.notes.includes(nid)) hit.notes.push(nid);
      } else {
        hit.notes = hit.notes.filter(nid => !noteIds.includes(nid));
      }
      return hit;
    };
    if (args.includes('--plan')) {
      const plan = JSON.parse(option('--plan'));
      const results = plan.map(step => {
        const hit = applyOne(step.collection, step.notes);
        return {
          collectionId: hit.id,
          collectionTitle: hit.name,
          ...(action === 'assign' ? { assigned: step.notes } : { removed: step.notes }),
          skipped: [],
          rateLimited: null,
        };
      });
      save();
      output([{ action, ok: true, userId: uid, results, rateLimited: null }]);
    } else {
      const target = option('--collection');
      const noteIds = option('--notes').split(',').filter(Boolean);
      const hit = applyOne(target, noteIds);
      save();
      output([{
        action,
        ok: true,
        userId: uid,
        collectionId: hit.id,
        collectionTitle: hit.name,
        ...(action === 'assign' ? { assigned: noteIds } : { removed: noteIds }),
        skipped: [],
        rateLimited: null,
      }]);
    }
  } else if (action === 'delete') {
    const tokens = option('--collection').split(',').filter(Boolean);
    const force = args.includes('--force') && option('--force') === 'true';
    const deleted = [];
    const refusedNonEmpty = [];
    const notFound = [];
    for (const tok of tokens) {
      const hit = state.collections.find(c => c.id === tok || c.name === tok);
      if (!hit) { notFound.push(tok); continue; }
      if (hit.paid === 1) { refusedNonEmpty.push({ id: hit.id, name: hit.name, reason: 'paid_collection_protected' }); continue; }
      if ((hit.notes || []).length > 0 && !force) {
        refusedNonEmpty.push({ id: hit.id, name: hit.name, noteCount: hit.notes.length, reason: 'collection_not_empty' });
        continue;
      }
      deleted.push({ id: hit.id, name: hit.name, previousNoteCount: (hit.notes || []).length });
      state.collections = state.collections.filter(c => c.id !== hit.id);
    }
    save();
    output([{ action: 'delete', ok: refusedNonEmpty.length === 0, userId: uid, deleted, refusedNonEmpty, notFound, collections: state.collections.map(serializeCol) }]);
  } else if (action === 'sort') {
    const target = option('--collection');
    const hit = state.collections.find(c => c.id === target || c.name === target);
    if (!hit) { process.stderr.write(`Collection not found: ${target}\n`); process.exit(1); }
    const noteIds = option('--notes').split(',').filter(Boolean);
    hit.notes = [...noteIds, ...(hit.notes || []).filter(nid => !noteIds.includes(nid))];
    save();
    output([{ action: 'sort', ok: true, userId: uid, collectionId: hit.id, collectionTitle: hit.name, noteIds, count: noteIds.length }]);
  }
} else if (args[0] === 'doctor') output({ ok: true });
else { process.stderr.write(`Unexpected fixture command: ${command}\n`); process.exitCode = 1; }
