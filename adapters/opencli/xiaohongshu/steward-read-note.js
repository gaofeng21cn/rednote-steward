import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { validateNoteId, openEditor, readEditor, waitFor } from './editor-helpers.mjs';
import { readDeclarations } from './declarations.mjs';
import { withOwnedTabCleanup } from './owned-tab.mjs';
import { CREATOR_HOST, toNoteSnapshot } from './shared-dom.mjs';

export const readCoverHash = (page, url) => page.evaluate(`(async()=>{
  const u=new URL(${JSON.stringify(url)});
  if(u.protocol!=='https:'||u.username||u.password||u.port||!['xhscdn.com','xhsimg.com','xiaohongshu.com'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h)))throw new Error('cover URL is outside the platform media hosts');
  const ac=new AbortController(),t=setTimeout(()=>ac.abort(),30000);
  try{
    const r=await fetch(u,{redirect:'error',signal:ac.signal});
    if(!r.ok||!r.body)throw new Error('cover download failed');
    const rd=r.body.getReader(),chunks=[];let len=0;
    try{for(;;){const{done,value}=await rd.read();if(done)break;len+=value.byteLength;if(len>20*1024*1024)throw new Error('cover size is outside bounds');chunks.push(value);}}finally{await rd.cancel();}
    if(!len)throw new Error('cover size is outside bounds');
    const b=new Uint8Array(len);let off=0;for(const c of chunks){b.set(c,off);off+=c.byteLength;}
    const d=await crypto.subtle.digest('SHA-256',b);
    return{sha256:[...new Uint8Array(d)].map(v=>v.toString(16).padStart(2,'0')).join(''),bytes:len};
  }finally{clearTimeout(t);}
})()`);

export async function readNote(page, noteId, noteType = 'normal', { coverHash = false } = {}) {
  if (!['normal', 'video'].includes(noteType)) throw new CommandExecutionError('note-type must be normal or video');
  await openEditor(page, validateNoteId(noteId), noteType);
  let row = await readEditor(page);
  if (!row) throw new CommandExecutionError('The editor fields could not be read');
  const live = typeof page.cdp === 'function';
  if (noteType === 'video' || row.videoPresent) {
    await waitFor(page, async () => { row = await readEditor(page); return row?.videoPresent && Boolean(row.video?.src); }, 15_000, 500, 'saved video source');
  } else if (live && typeof page.wait === 'function') await page.wait({ time: 0.45 });
  const evidence = coverHash && row.cover?.url ? await readCoverHash(page, row.cover.url) : null;
  if (evidence) {
    const after = await readEditor(page);
    if (after?.cover?.url !== row.cover.url) throw new CommandExecutionError('Cover changed during content readback');
    row = after;
  }
  return { ...toNoteSnapshot(noteId, row, await readDeclarations(page, { settleMs: live ? 1600 : 0 })), ...(evidence ? { coverContent: evidence } : {}) };
}

cli({
  site: 'xiaohongshu', name: 'steward-read-note', description: 'Read saved title, body, native topic nodes and media from the creator editor',
  access: 'read', domain: CREATOR_HOST, strategy: Strategy.COOKIE, browser: true, navigateBefore: false,
  args: [
    { name: 'note-id', required: true, positional: true, help: '24-character note ID' },
    { name: 'note-type', default: 'normal', help: 'normal or video editor' },
    { name: 'cover-hash', type: 'bool', default: false, help: 'Read the current cover bytes in the bound browser context' },
  ],
  columns: ['noteId', 'title', 'body', 'topics', 'imageCount', 'images', 'mediaType', 'videoPresent', 'video', 'cover', 'declarations', 'verification', 'url'],
  func: withOwnedTabCleanup(async (page, kw) => [await readNote(page, String(kw['note-id'] ?? ''), kw['note-type'] || 'normal', { coverHash: kw['cover-hash'] === true })]),
});
