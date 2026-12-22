import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/lib/db.mjs';
import { compareReadback } from '../src/lib/controller.mjs';
import { runCli as command, spawnCli } from './fixtures/inproc-cli.mjs';
const fake = fileURLToPath(new URL('./fixtures/fake-opencli.mjs',import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'rednote-controller-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const env={...process.env,XHS_OPS_HOME:path.join(root,'private'),XHS_OPS_OWNER_HOME:path.join(root,'owners'),XHS_OPS_OPENCLI_BIN:fake,FAKE_OPENCLI_STATE:path.join(root,'platform.json')};
  const account=await command(['account','add','demo','--user-id','demo-user-001','--profile','demo-profile'],env);
  assert.equal(account.code,0,account.stderr);
  async function content(name='Example',extra={}) {
    const dir=path.join(root,name); await fs.mkdir(dir);
    await fs.writeFile(path.join(dir,'image.png'),png);
    await fs.writeFile(path.join(dir,'post.json'),JSON.stringify({account:'demo',kind:'publish',title:name,body:'A specific street-corner discovery.',topics:['城市漫步'],images:['image.png'],...extra}));
    return dir;
  }
  async function queued(name='Example',extra={}) {
    const dir=await content(name,extra);
    const ingest=await command(['ingest',dir],env); assert.equal(ingest.code,0,ingest.stderr);
    const id=ingest.json.taskId;
    const approval=await command(['approve',id,'--authorization','Owner requested this example batch'],env); assert.equal(approval.code,0,approval.stderr);
    return {id,dir};
  }
  return {root,env,content,queued};
}
async function platform(env) {return JSON.parse(await fs.readFile(env.FAKE_OPENCLI_STATE,'utf8'));}

test('concurrent fresh setup and ingestion preserve one binding and one task',async t=>{
  const f=await fixture(t);
  const dir=await f.content();
  const results=await Promise.all([spawnCli(['ingest',dir],f.env),spawnCli(['ingest',dir],f.env)]);
  assert.ok(results.every(r=>r.code===0),results.map(r=>r.stderr).join('\n'));
  assert.equal(results[0].json.taskId,results[1].json.taskId);
  assert.equal(results.filter(r=>r.json.duplicate).length,1);
  const freshEnv={...f.env,XHS_OPS_HOME:path.join(f.root,'concurrent-fresh')};
  const first=await Promise.all([spawnCli(['init'],freshEnv),spawnCli(['init'],freshEnv)]);
  assert.ok(first.every(r=>r.code===0),first.map(r=>r.stderr).join('\n'));
});

test('two CLI processes claim one queued task exactly once',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  const env={...f.env,FAKE_PUBLISH_DELAY:'80'};
  const results=await Promise.all([spawnCli(['run',id],env),spawnCli(['run',id],env)]);
  assert.equal(results.filter(r=>r.json?.state==='verified').length,1,JSON.stringify(results));
  assert.equal((await platform(env)).writes,1);
  const task=(await command(['show',id],env)).json.task;
  assert.equal(task.attempts,1); assert.equal(task.state,'verified');
});

test('two different tasks for the same account cannot publish concurrently',async t=>{
  const f=await fixture(t); const a=await f.queued('One'); const b=await f.queued('Two');
  const env={...f.env,FAKE_PUBLISH_DELAY:'80'};
  const results=await Promise.all([spawnCli(['run',a.id],env),spawnCli(['run',b.id],env)]);
  assert.equal((await platform(env)).writes,1);
  assert.equal(results.filter(r=>r.stderr.includes('Account is blocked')).length,1,JSON.stringify(results));
});

test('changing media after ingest continues cleanly with live local files',async t=>{
  const f=await fixture(t); const {id,dir}=await f.queued();
  await fs.appendFile(path.join(dir,'image.png'),'changed');
  const result=await command(['run',id],f.env);
  assert.equal(result.json.state,'verified');
});

test('publishing preserves an image filename containing a comma',async t=>{
  const f=await fixture(t);
  const dir=await f.content('Comma image');
  await fs.rename(path.join(dir,'image.png'),path.join(dir,'image,detail.png'));
  const post=JSON.parse(await fs.readFile(path.join(dir,'post.json'),'utf8'));
  await fs.writeFile(path.join(dir,'post.json'),JSON.stringify({...post,images:['image,detail.png']}));
  const {id}=await (async()=>{
    const ingest=await command(['ingest',dir],f.env); assert.equal(ingest.code,0,ingest.stderr);
    await command(['approve',ingest.json.taskId,'--authorization','Owner requested this synthetic batch'],f.env);
    return {id:ingest.json.taskId};
  })();
  const result=await command(['run',id],f.env);
  assert.equal(result.json.state,'verified',result.stderr);
  assert.equal((await platform(f.env)).notes[0].imageCount,1);
});

test('wrong stable user ID fails even when the browser nickname looks familiar',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  const result=await command(['run',id],{...f.env,FAKE_USER_ID:'someone-else'});
  assert.equal(result.json.state,'failed'); assert.match(result.json.error,/identity mismatch/);
  await assert.rejects(()=>fs.stat(f.env.FAKE_OPENCLI_STATE));
});

test('an unknown submission blocks a second task and reconciles without another write',async t=>{
  const f=await fixture(t); const a=await f.queued('One'); const b=await f.queued('Two');
  const lost=await command(['run',a.id],{...f.env,FAKE_MODE:'unknown'});
  assert.equal(lost.json.state,'needs_review');
  const blocked=await command(['run',b.id],f.env); assert.match(blocked.stderr,/Account is blocked/);
  const approve=await command(['approve',a.id],f.env); assert.match(approve.stderr,/reconcile/);
  const restored=await command(['reconcile',a.id],f.env); assert.equal(restored.json.state,'verified',restored.stderr);
  assert.equal((await platform(f.env)).writes,1);
  assert.equal((await command(['run',b.id],f.env)).json.state,'verified');
  assert.equal((await platform(f.env)).writes,2);
});

test('absence cannot override an observed candidate note',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  await command(['run',id],{...f.env,FAKE_MODE:'unknown'});
  const result=await command(['reconcile',id,'--absent','--reason','An operator assertion'],f.env);
  assert.match(result.stderr,/candidate note exists/); assert.equal((await platform(f.env)).writes,1);
});

test('future tasks remain queued even when explicitly selected',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  await command(['approve',id,'--at','2099-01-01T00:00:00Z'],f.env);
  const result=await command(['run',id],f.env); assert.match(result.stderr,/scheduled/);
  assert.equal((await command(['show',id],f.env)).json.task.state,'queued');
});

test('recovery refuses a live orphaned browser writer',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  const db=openDatabase(path.join(f.env.XHS_OPS_HOME,'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='running',runner_pid=99999999,adapter_pid=?,write_started_at=? WHERE id=?").run(process.pid,new Date().toISOString(),id); db.close();
  const result=await command(['reconcile',id],f.env); assert.match(result.stderr,/writer is still running/);
});

test('a new attempt clears previous submission markers before recovery',async t=>{
  const f=await fixture(t); const {id}=await f.queued();
  const db=openDatabase(path.join(f.env.XHS_OPS_HOME,'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET attempts=1,write_started_at=?,baseline_ids_json='[]',readback_json='{}' WHERE id=?").run('2020-01-01T00:00:00Z',id); db.close();
  const result=await command(['run',id],{...f.env,FAKE_USER_ID:'wrong-user'}); assert.equal(result.json.state,'failed');
  const show=(await command(['show',id],f.env)).json;
  assert.equal(show.task.write_started_at,null); assert.equal(show.task.baseline_ids,null); assert.equal(show.task.readback,null);
  assert.equal(show.events.find(e=>e.event==='execution_claimed').payload.previousAttempt.writeStartedAt,'2020-01-01T00:00:00Z');
});

test('plain topic text and missing custom-cover confirmation never produce verified',()=>{
  const task={title:'Example',body:'Caption',topics:['城市漫步'],images:[{sha256:'synthetic'}],platform_note_id:'000000000000000000000001'};
  const row={noteId:task.platform_note_id,title:task.title,body:task.body,topics:['城市漫步'],imageCount:1,mediaType:'image',verification:{title:true,body:true,nativeTopics:true,imageCount:true}};
  assert.equal(compareReadback(task,row).matched,false);
  const videoTask={...task,kind:'publish',images:[],video:{path:'clip.mp4'},cover:{path:'cover.png'}};
  const videoRow={...row,topics:[{id:'topic-1',name:'城市漫步'}],mediaType:'video',videoPresent:true,video:{src:'https://example.invalid/video.mp4',duration:65.13},cover:{url:'https://example.invalid/cover'}};
  assert.equal(compareReadback(videoTask,videoRow).matched,false);
  assert.equal(compareReadback(videoTask,videoRow,{cover:{confirmationClicked:true}}).matched,true);
  const declaredTask = { ...videoTask, declarations: { original: true, aiGenerated: false } };
  assert.equal(compareReadback(declaredTask,videoRow,{cover:{confirmationClicked:true}}).matched,false);
  const saved = { ...videoRow, declarations: { values: { original: true, aiGenerated: false }, verification: 'saved-composer-controls' } };
  assert.equal(compareReadback(declaredTask,saved,{cover:{confirmationClicked:true}}).matched,true);
  const editTask = { ...videoTask, kind: 'edit', source_note_id: task.platform_note_id,
    baseline_note: { ...videoRow, video: { src: 'https://example.invalid/old-video.mp4', duration: 65.13 },
      cover: { url: 'https://example.invalid/old-cover.jpg' } } };
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/old-cover.jpg' } }, {
    cover: { confirmationClicked: true, identityVerifiedAfterSave: true },
  }).matched, false);
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/new-cover.jpg' } }, {
    cover: { selectionVerified: true, confirmationClicked: true, identityVerifiedAfterSave: true,
      preCoverSource: 'https://example.invalid/auto-cover.jpg', source: 'https://example.invalid/new-cover.jpg' },
  }).matched, true);
  assert.equal(compareReadback(editTask, { ...videoRow, video: { ...videoRow.video, duration: null },
    cover: { url: 'https://example.invalid/new-cover.jpg' } }, {
    cover: { selectionVerified: true, confirmationClicked: true, identityVerifiedAfterSave: true,
      preCoverSource: 'https://example.invalid/auto-cover.jpg', source: 'https://example.invalid/new-cover.jpg' },
  }).matched, true);
  const confirmedPreview = { cover: { selectionVerified: true, confirmationClicked: true, identityVerifiedAfterSave: true,
    preCoverSource: 'https://example.invalid/auto-cover.jpg', source: 'https://example.invalid/selected.jpg' } };
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/auto-cover.jpg' } }, confirmedPreview).checks.customCover, false);
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/another-auto.jpg' } }, confirmedPreview).checks.customCover, true);
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/selected.jpg' } }, {
    cover: { ...confirmedPreview.cover, selectionVerified: false, source: 'blob:selected' },
  }).checks.customCover, false);
  assert.equal(compareReadback(editTask, { ...videoRow, cover: { url: 'https://example.invalid/transformed.jpg' } }, {
    cover: { ...confirmedPreview.cover, source: 'https://example.invalid/selected-preview.jpg' },
  }).checks.customCover, true);
  const coverOnlyTask = { ...editTask, video: null, cover: { path: 'cover.png' } };
  const coverOnlyPublication = { cover: { selectionVerified: true, confirmationClicked: true, identityVerifiedAfterSave: true,
    preCoverSource: 'https://example.invalid/old-cover.jpg', source: 'https://example.invalid/new-cover.jpg' } };
  const coverOnlyReadback = { ...videoRow, video: editTask.baseline_note.video,
    cover: { url: 'https://example.invalid/new-cover.jpg' } };
  const coverOnlyVerification = compareReadback(coverOnlyTask, coverOnlyReadback, coverOnlyPublication);
  assert.equal(coverOnlyVerification.matched, true);
  assert.equal(coverOnlyVerification.checks.customCover, true);
  assert.equal(coverOnlyVerification.checks.videoPreserved, true);
  assert.equal('videoReplacement' in coverOnlyVerification.checks, false);
  assert.equal(compareReadback(coverOnlyTask, { ...videoRow, cover: { url: 'https://example.invalid/old-cover.jpg' } }, coverOnlyPublication).checks.customCover, false);
  assert.equal(compareReadback(coverOnlyTask, { ...coverOnlyReadback, video: videoRow.video }, coverOnlyPublication).checks.videoPreserved, false);
});

test('video with a custom cover flows through publication and explicit field verification',async t=>{
  const f=await fixture(t);
  const dir=await f.content('Video example',{images:[],video:'clip.mp4',cover:'image.png'});
  await fs.writeFile(path.join(dir,'clip.mp4'),Buffer.from([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0]));
  const id=(await command(['ingest',dir],f.env)).json.taskId;
  await command(['approve',id],f.env);
  const result=await command(['run',id],f.env);
  assert.equal(result.json.state,'verified',result.stderr);
  assert.equal(result.json.verification.limits.customCover,'selection-confirmed-and-cover-present');
  assert.equal(result.json.verification.limits.mediaBytes,'not-compared');
  assert.equal((await platform(f.env)).writes,1);
});

async function videoEdit(t, { cover = false, coverOnly = false, imageTarget = false } = {}) {
  const f = await fixture(t);
  const noteId = '00000000000000000000000a';
  const original = { noteId, title: 'Previous edition', body: 'Original caption', topics: [],
    imageCount: imageTarget ? 1 : 0, mediaType: imageTarget ? 'image' : 'video', videoPresent: !imageTarget,
    video: imageTarget ? null : { src: 'https://example.invalid/previous.mp4', duration: 65.13 },
    cover: imageTarget ? null : { url: 'https://example.invalid/cover-original.jpg' },
    verification: { title: true, body: true, nativeTopics: true, imageCount: true } };
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ notes: [original], writes: 0 }));
  const dir = await f.content('Revised video', { kind: 'edit', sourceNoteId: noteId,
    images: [], ...(!coverOnly ? { video: 'clip.mp4' } : {}), ...(cover || coverOnly ? { cover: 'image.png' } : {}) });
  if (!coverOnly) await fs.writeFile(path.join(dir, 'clip.mp4'), Buffer.from([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0]));
  const imported = await command(['ingest', dir], f.env);
  assert.equal(imported.code, 0, imported.stderr);
  await command(['approve', imported.json.taskId, '--authorization', 'Replace this synthetic edition'], f.env);
  return { ...f, id: imported.json.taskId, noteId, original };
}

test('cover-only edit uses one save and preserves the existing video', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  const env = { ...f.env, FAKE_REQUIRE_VIDEO_READ: '1' };
  const preview = await command(['run', f.id, '--dry-run'], env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(preview.json.argv.includes('--video'), false);
  assert.equal(preview.json.argv.includes('--images'), false);
  assert.equal(preview.json.argv.includes('--cover'), true);
  const result = await command(['run', f.id], env);
  assert.equal(result.json.state, 'verified', JSON.stringify(result));
  assert.equal(result.json.platformNoteId, f.noteId);
  assert.equal(result.json.verification.checks.customCover, true);
  assert.equal(result.json.verification.checks.videoPreserved, true);
  assert.equal(result.json.verification.limits.videoReplacement, 'not-requested');
  const state = await platform(env);
  assert.equal(state.writes, 1);
  assert.equal(state.notes.length, 1);
  assert.deepEqual(state.notes[0].video, f.original.video);
  assert.notEqual(state.notes[0].cover.url, f.original.cover.url);
  assert.equal(state.notes[0].title, 'Revised video');
  assert.deepEqual(state.notes[0].topics, [{ id: 'topic-1', name: '城市漫步' }]);
});

test('cover-only edit rejects an image target before a platform write', async t => {
  const f = await videoEdit(t, { coverOnly: true, imageTarget: true });
  const result = await command(['run', f.id], f.env);
  assert.equal(result.json.state, 'failed', JSON.stringify(result));
  assert.match(result.json.error, /existing video note/);
  const state = await platform(f.env);
  assert.equal(state.writes, 0);
  assert.deepEqual(state.notes[0], f.original);
});

test('cover-only lost response reconciles selected cover evidence without uploading video or resubmitting', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  const env = { ...f.env, FAKE_REQUIRE_VIDEO_READ: '1' };
  const unknown = await command(['run', f.id], { ...env, FAKE_MODE: 'unknown-cover-only' });
  assert.equal(unknown.json.state, 'needs_review', JSON.stringify(unknown));
  const show = (await command(['show', f.id], env)).json;
  const attempted = show.events.findLast(event => event.event === 'phase'
    && event.payload.phase === 'submit_attempted' && event.payload.detail?.stage === 'cover-and-copy');
  assert.equal(attempted.payload.detail.attemptId, show.task.attempt_id);
  assert.equal(attempted.payload.detail.cover.preCoverSource, f.original.cover.url);
  assert.equal(attempted.payload.detail.cover.identityVerifiedAfterSave, false);
  const restored = await command(['reconcile', f.id], env);
  assert.equal(restored.json.state, 'verified', JSON.stringify(restored));
  assert.equal(restored.json.verification.checks.customCover, true);
  assert.equal(restored.json.verification.checks.videoPreserved, true);
  const state = await platform(env);
  assert.equal(state.writes, 1);
  assert.deepEqual(state.notes[0].video, f.original.video);
  assert.equal(state.notes[0].cover.url, attempted.payload.detail.cover.source);
});

test('cover-only recovery without a saved selection or selected-source evidence remains unresolved', async t => {
  for (const mode of ['cover-only-stage-only', 'cover-only-keep-cover', 'cover-only-no-evidence']) {
    const f = await videoEdit(t, { coverOnly: true });
    const interrupted = await command(['run', f.id], { ...f.env, FAKE_MODE: mode });
    assert.equal(interrupted.json.state, 'needs_review', JSON.stringify(interrupted));
    const writes = (await platform(f.env)).writes;
    assert.equal(writes, mode === 'cover-only-stage-only' ? 0 : 1);
    const restored = await command(['reconcile', f.id], f.env);
    assert.equal(restored.json.state, 'needs_review', JSON.stringify(restored));
    assert.equal(restored.json.verification.checks.customCover, false);
    const rerun = await command(['run', f.id], f.env);
    assert.match(rerun.stderr, /only queued tasks/);
    const state = await platform(f.env);
    assert.equal(state.writes, writes);
    assert.deepEqual(state.notes[0].video, f.original.video);
  }
});

test('video replacement and cover keep the same note ID with changed saved media', async t => {
  const f = await videoEdit(t, { cover: true });
  const result = await command(['run', f.id], f.env);
  assert.equal(result.json.state, 'verified', JSON.stringify(result));
  assert.equal(result.json.platformNoteId, f.noteId);
  assert.equal(result.json.verification.checks.videoReplacement, true);
  assert.equal(result.json.verification.limits.mediaBytes, 'not-compared');
  const state = await platform(f.env);
  assert.equal(state.notes.length, 1);
  assert.equal(state.writes, 2);
});

test('a lost cover-stage response reconciles the cover selection and changed saved resource without resubmitting', async t => {
  const f = await videoEdit(t, { cover: true });
  const unknown = await command(['run', f.id], { ...f.env, FAKE_MODE: 'unknown-cover' });
  assert.equal(unknown.json.state, 'needs_review');
  const show = (await command(['show', f.id], f.env)).json;
  const attempted = show.events.findLast(event => event.event === 'phase' && event.payload.detail?.stage === 'cover-and-copy'
    && event.payload.phase === 'submit_attempted');
  assert.equal(attempted.payload.detail.attemptId, show.task.attempt_id);
  assert.equal(attempted.payload.detail.cover.identityVerifiedAfterSave, false);
  const restored = await command(['reconcile', f.id], f.env);
  assert.equal(restored.json.state, 'verified', JSON.stringify(restored));
  assert.equal(restored.json.verification.limits.customCover, 'selection-confirmed-and-saved-resource-changed; transformed-bytes-not-compared');
  assert.equal((await platform(f.env)).writes, 2);
});

test('a video-stage auto cover or an unsaved selected cover remains unresolved', async t => {
  for (const mode of ['video-stage-only', 'keep-cover']) {
    const f = await videoEdit(t, { cover: true });
    const interrupted = await command(['run', f.id], { ...f.env, FAKE_MODE: mode });
    assert.equal(interrupted.json.state, 'needs_review');
    const writes = (await platform(f.env)).writes;
    const handoff = (await command(['handoff', f.id], f.env)).json;
    assert.match(handoff.next, /cover on this same note/);
    assert.match(handoff.next, /keep the saved video/);
    assert.match(handoff.next, /reconcile/);
    const restored = await command(['reconcile', f.id], f.env);
    assert.equal(restored.json.state, 'needs_review', JSON.stringify(restored));
    assert.equal(restored.json.verification.checks.customCover, false);
    assert.equal((await platform(f.env)).writes, writes);
    const rerun = await command(['run', f.id], f.env);
    assert.match(rerun.stderr, /only queued tasks/);
    assert.equal((await platform(f.env)).writes, writes);
  }
});

test('cover evidence from an older attempt cannot verify a partial current attempt', async t => {
  const f = await videoEdit(t, { cover: true });
  await command(['run', f.id], { ...f.env, FAKE_MODE: 'unknown-cover' });
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  const task = db.prepare('SELECT attempt_id FROM tasks WHERE id=?').get(f.id);
  const old = db.prepare("SELECT payload_json FROM events WHERE task_id=? AND event='phase' ORDER BY id DESC LIMIT 1").get(f.id);
  db.prepare("UPDATE tasks SET attempt_id='attempt_current' WHERE id=?").run(f.id);
  db.prepare("INSERT INTO events(task_id,event,payload_json,created_at) VALUES(?,?,?,?)")
    .run(f.id, 'execution_claimed', JSON.stringify({ attemptId: 'attempt_current', previousAttempt: { attemptId: task.attempt_id } }), new Date().toISOString());
  db.prepare("INSERT INTO events(task_id,event,payload_json,created_at) VALUES(?,?,?,?)")
    .run(f.id, 'phase', old.payload_json, new Date().toISOString());
  db.close();
  const restored = await command(['reconcile', f.id], f.env);
  assert.equal(restored.json.state, 'needs_review', JSON.stringify(restored));
  assert.equal(restored.json.verification.checks.customCover, false);
  assert.equal((await platform(f.env)).writes, 2);
});

test('a timed-out video replacement reconciles the saved note without resubmitting', async t => {
  const f = await videoEdit(t);
  const unknown = await command(['run', f.id], { ...f.env, FAKE_MODE: 'unknown' });
  assert.equal(unknown.json.state, 'needs_review');
  const result = await command(['reconcile', f.id], f.env);
  assert.equal(result.json.state, 'verified', JSON.stringify(result));
  assert.equal(result.json.platformNoteId, f.noteId);
  assert.equal((await platform(f.env)).writes, 1);
});

test('matching copy and duration cannot verify a video that remained unchanged', async t => {
  const f = await videoEdit(t);
  const result = await command(['run', f.id], { ...f.env, FAKE_MODE: 'keep-video' });
  assert.equal(result.json.state, 'submitted');
  assert.equal(result.json.verification.checks.videoReplacement, false);
  assert.equal((await platform(f.env)).writes, 1);
});

test('a video replacement cannot write to an image note', async t => {
  const f = await videoEdit(t, { imageTarget: true });
  const result = await command(['run', f.id], f.env);
  assert.equal(result.json.state, 'failed');
  assert.match(result.json.error, /existing video note/);
  assert.equal((await platform(f.env)).writes, 0);
});

test('an unchanged edit can be cleared only after reading its saved baseline', async t => {
  const f = await videoEdit(t);
  const original = (await platform(f.env)).notes[0];
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='needs_review',baseline_note_json=?,write_started_at=? WHERE id=?")
    .run(JSON.stringify(original), new Date().toISOString(), f.id);
  db.close();
  const cleared = await command(['reconcile', f.id, '--absent', '--reason',
    'Inspected the unchanged note and composer; no replacement remains in progress.'], f.env);
  assert.equal(cleared.json.state, 'failed', JSON.stringify(cleared));
  assert.equal(cleared.json.retryRequiresAuthorization, true);
  assert.equal((await platform(f.env)).writes, 0);
});

test('operator absence cannot override a changed edit target or missing baseline', async t => {
  const f = await videoEdit(t);
  const original = (await platform(f.env)).notes[0];
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='needs_review',baseline_note_json=? WHERE id=?").run(JSON.stringify(original), f.id);
  const changed = { ...original, body: 'A saved partial revision' };
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ notes: [changed], writes: 0 }));
  const refused = await command(['reconcile', f.id, '--absent', '--reason', 'No change expected'], f.env);
  assert.match(refused.stderr, /target changed/);
  db.prepare('UPDATE tasks SET baseline_note_json=NULL WHERE id=?').run(f.id);
  db.close();
  const noBaseline = await command(['reconcile', f.id, '--absent', '--reason', 'No change expected'], f.env);
  assert.match(noBaseline.stderr, /baseline is incomplete/);
});

test('batch pause remains effective for tasks authorized after the pause and cancellation is safe', async t => {
  const f = await fixture(t);
  const a = await f.queued('Pause one');
  const paused = await command(['pause', '--account', 'demo', '--reason', 'Pause this series'], f.env);
  assert.equal(paused.json.persistent, true);
  const b = await f.queued('Pause two');
  const noTask = await command(['run', '--account', 'demo'], f.env);
  assert.equal(noTask.json.executed.length, 0);
  const cancelled = await command(['cancel', b.id, '--reason', 'Use another edition'], f.env);
  assert.equal(cancelled.json.state, 'cancelled');
  const resumed = await command(['resume', '--account', 'demo'], f.env);
  assert.ok(resumed.json.resumed.includes(a.id));
  const result = await command(['run', '--account', 'demo'], f.env);
  assert.equal(result.json.taskId, a.id);
  assert.equal(result.json.state, 'verified');
  assert.equal((await platform(f.env)).writes, 1);
});

test('typed adapter errors and prepared-only handoffs retain durable phase without a second submission', async t => {
  const f = await fixture(t);
  const a = await f.queued('Typed error');
  const failure = await command(['run', a.id], { ...f.env, FAKE_MODE: 'typed-error' });
  assert.equal(failure.json.errorCode, 'selector_drift');
  const failed = (await command(['show', a.id], f.env)).json.task;
  assert.equal(failed.last_error_code, 'selector_drift');
  assert.equal(failed.last_error_detail.code, 'selector_drift');
  await command(['reconcile', a.id, '--absent', '--reason', 'Inspected the composer and no submission exists'], f.env);
  const b = await f.queued('Prepare handoff');
  const prepared = await command(['prepare', b.id], f.env);
  assert.equal(prepared.json.submitted, false, JSON.stringify(prepared));
  const show = (await command(['show', b.id], f.env)).json;
  assert.equal(show.task.phase, 'prepared');
  assert.equal(show.task.write_started_at, null);
  assert.equal(show.task.state, 'needs_review');
  assert.ok(show.events.some(event => event.event === 'phase' && event.payload.phase === 'prepared'));
  const direct = await command(['run', b.id], f.env);
  assert.notEqual(direct.code, 0);
  await assert.rejects(() => fs.stat(f.env.FAKE_OPENCLI_STATE));
});

test('manual completion links the original task through readback without publishing', async t => {
  const f = await fixture(t); const { id } = await f.queued('Manual example');
  const noteId = '0000000000000000000000ab';
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ writes: 0, notes: [{ noteId,
    title: 'Manual example', body: 'A specific street-corner discovery.', topics: [{ id: 'topic-1', name: '城市漫步' }],
    imageCount: 1, mediaType: 'image', verification: { title: true, body: true, nativeTopics: true, imageCount: true } }] }));
  const readLog = path.join(f.root, 'note-reads.log');
  const result = await command(['link-existing', id, '--note-id', noteId, '--reason', 'Owner manually completed the prepared post'], { ...f.env, FAKE_READ_LOG: readLog });
  assert.equal(result.json.state, 'verified', JSON.stringify(result));
  assert.equal(result.json.publishedByThisCall, false);
  assert.equal(result.json.platformNoteId, noteId);
  assert.equal((await platform(f.env)).writes, 0);
  assert.equal(await fs.readFile(readLog, 'utf8'), `${noteId}\n`);
  const readback = (await command(['show', id], f.env)).json;
  assert.ok(readback.events.some(event => event.event === 'manual_publication_claimed'));
});

test('manual linking reserves a queued task before browser awaits so run cannot race a duplicate publish', async t => {
  const f = await fixture(t); const { id } = await f.queued('Manual race');
  const noteId = '0000000000000000000000ac';
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ writes: 0, notes: [{ noteId,
    title: 'Manual race', body: 'A specific street-corner discovery.', topics: [{ id: 'topic-1', name: '城市漫步' }],
    imageCount: 1, mediaType: 'image', verification: { title: true, body: true, nativeTopics: true, imageCount: true } }] }));
  const linking = spawnCli(['link-existing', id, '--note-id', noteId, '--reason', 'Manual publication inspected'], { ...f.env, FAKE_READ_DELAY: '120' });
  let reserved = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    const state = (await command(['show', id], f.env)).json.task;
    if (state.phase?.startsWith('manual_link_')) { reserved = true; break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(reserved, true);
  const run = await command(['run', id], f.env);
  assert.notEqual(run.code, 0);
  assert.match(run.stderr,/needs_review/);
  assert.equal((await linking).json.state, 'verified');
  assert.equal((await platform(f.env)).writes, 0);
});

test('batch ingestion assigns an unbatched duplicate but never moves another batch silently', async t => {
  const f = await fixture(t);
  const dir = await f.content('Existing package');
  const first = await command(['ingest', dir], f.env);
  const grouped = await command(['ingest-batch', dir, '--batch', 'trip-a'], f.env);
  assert.equal(grouped.json.results[0].taskId, first.json.taskId);
  assert.equal(grouped.json.summary.included, 1);
  assert.equal((await command(['show', first.json.taskId], f.env)).json.task.batch_id, 'trip-a');
  const another = await command(['ingest-batch', dir, '--batch', 'trip-b'], f.env);
  assert.equal(another.json.summary.excluded, 1);
  assert.equal(another.json.results[0].existingBatch, 'trip-a');
});

test('metrics collection keeps both observations and treats missing and zero differently', async t => {
  const f = await fixture(t);
  const first = await command(['collect', '--account', 'demo'], f.env);
  const second = await command(['collect', '--account', 'demo'], f.env);
  assert.equal(first.code, 0, first.stderr); assert.equal(second.code, 0, second.stderr);
  const result = await command(['metrics-history', '--account', 'demo'], f.env);
  assert.equal(result.json.observations.length, 2);
  assert.equal(result.json.observations[0].account_user_id, 'demo-user-001');
  assert.equal(result.json.observations[0].likes, null);
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM metrics').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM metric_observations').get().count, 2);
  db.close();
});

test('missing-baseline legacy attempts support inspected absence without treating title matches as proof', async t => {
  const f = await fixture(t); const { id } = await f.queued('Legacy upload');
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='needs_review',baseline_ids_json=NULL,write_started_at=?,phase='prepared' WHERE id=?").run(new Date().toISOString(), id);
  db.close();
  const unresolved = await command(['reconcile', id], f.env);
  assert.equal(unresolved.json.state, 'needs_review');
  const candidateId = '0000000000000000000000aa';
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ writes: 0, notes: [{ noteId: candidateId, title: 'Legacy upload' }] }));
  const candidates = await command(['reconcile', id, '--absent', '--reason', 'Composer inspected'], f.env);
  assert.equal(candidates.json.state, 'needs_review');
  assert.equal(candidates.json.candidates[0].noteId, candidateId);
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ writes: 0, notes: [] }));
  const cleared = await command(['reconcile', id, '--absent', '--reason', 'Read account inventory and inspected composer; no note or active upload exists'], f.env);
  assert.equal(cleared.json.state, 'failed');
  assert.equal(cleared.json.retryRequiresAuthorization, true);
  assert.equal((await platform(f.env)).writes, 0);
});

test('owner conflicts defer an authorized task without consuming an execution attempt', async t => {
  const f = await fixture(t); const { id } = await f.queued('Owner wait');
  const { DatabaseSync } = await import('node:sqlite');
  const registry = new DatabaseSync(path.join(f.env.XHS_OPS_OWNER_HOME, 'registry.sqlite'));
  registry.prepare('UPDATE account_owners SET home=? WHERE account_user_id=?').run(path.join(f.root, 'other-owner'), 'demo-user-001');
  registry.close();
  const result = await command(['run', id], f.env);
  assert.equal(result.json.state, 'queued');
  assert.equal(result.json.deferred, true);
  assert.equal(result.json.errorCode, 'state_owner_conflict');
  const task = (await command(['show', id], f.env)).json.task;
  assert.equal(task.attempts, 0);
  assert.equal(task.authorization, 'Owner requested this example batch');
  assert.equal(task.phase, 'owner_blocked');
  await assert.rejects(() => fs.stat(f.env.FAKE_OPENCLI_STATE));
});

test('a deferred external owner in a batch does not block another account', async t => {
  const f = await fixture(t);
  const a = await f.queued('Batch owner wait');
  const added = await command(['account','add','second','--user-id','demo-user-002','--profile','second-profile'],f.env);
  assert.equal(added.code,0,added.stderr);
  const second = await f.content('Batch other account',{account:'second'});
  const b = (await command(['ingest',second],f.env)).json.taskId;
  await command(['approve',b],f.env);
  const db=openDatabase(path.join(f.env.XHS_OPS_HOME,'xhs-ops.sqlite'));
  db.prepare('UPDATE tasks SET batch_id=?').run('external-owner-batch'); db.close();
  const { DatabaseSync }=await import('node:sqlite');
  const registry=new DatabaseSync(path.join(f.env.XHS_OPS_OWNER_HOME,'registry.sqlite'));
  registry.prepare('UPDATE account_owners SET home=? WHERE account_user_id=?').run(path.join(f.root,'other-owner'),'demo-user-001'); registry.close();
  const output=await command(['run'],{...f.env,FAKE_USER_ID_BY_PROFILE:'1'});
  assert.equal(output.json.taskId,b,JSON.stringify(output));
  assert.equal(output.json.state,'verified',JSON.stringify(output));
  assert.equal(output.json.deferredTasks.length,1,JSON.stringify(output));
  assert.equal(output.json.deferredTasks[0].taskId,a.id);
  assert.equal((await platform(f.env)).writes,1);
});

test('prepared edits remain unresolved until explicit composer inspection and unchanged baseline confirm absence', async t => {
  const f = await videoEdit(t);
  const prepared = await command(['prepare', f.id], f.env);
  assert.equal(prepared.json.state, 'needs_review');
  assert.equal((await platform(f.env)).writes, 0);
  const unresolved = await command(['reconcile', f.id], f.env);
  assert.equal(unresolved.json.state, 'submitted');
  const cleared = await command(['reconcile', f.id, '--absent', '--reason', 'Read the unchanged saved video and closed the inspected prepared composer'], f.env);
  assert.equal(cleared.json.state, 'failed', JSON.stringify(cleared));
  assert.equal(cleared.json.retryRequiresAuthorization, true);
  assert.equal((await platform(f.env)).writes, 0);
});


test('historical cover recovery recomputes content without manufacturing old operation events', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  await command(['run', f.id], { ...f.env, FAKE_MODE: 'cover-only-no-evidence' });
  const before = (await command(['show', f.id], f.env)).json;
  const platformCover = before.task.cover.path;
  const env = { ...f.env, FAKE_COVER_FILE: platformCover };
  const receipt = path.join(f.root, 'cover-evidence.json');
  const created = await command(['cover-evidence', f.id, '--note-id', f.noteId, '--platform-cover', platformCover, '--output', receipt], env);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.json.comparison.matched, true);
  const linked = await command(['link-existing', f.id, '--note-id', f.noteId, '--reason', 'Verified saved cover content', '--cover-evidence', receipt], env);
  assert.equal(linked.json.state, 'verified', JSON.stringify(linked));
  assert.equal(linked.json.verification.limits.customCover, 'current-platform-content-recomputed');
  assert.equal(linked.json.verification.checks.videoPreserved, true);
  const after = (await command(['show', f.id], env)).json;
  assert.equal(after.events.filter(e => e.event === 'phase').length, before.events.filter(e => e.event === 'phase').length);
  assert.equal((await platform(env)).writes, 1);
});

test('missing bound cover bytes leave historical recovery unresolved', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  await command(['run', f.id], { ...f.env, FAKE_MODE: 'cover-only-no-evidence' });
  const task = (await command(['show', f.id], f.env)).json.task;
  const result = await command(['cover-evidence', f.id, '--note-id', f.noteId, '--platform-cover', task.cover.path, '--output', path.join(f.root, 'receipt.json')], f.env);
  assert.notEqual(result.code, 0); assert.match(result.stderr, /bound browser|Bound browser/);
  assert.equal((await command(['show', f.id], f.env)).json.task.state, 'needs_review');
  assert.equal((await platform(f.env)).writes, 1);
});

test('supersession retires only a historical task with a fresh verified same-note replacement', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  assert.equal((await command(['run', f.id], f.env)).json.state, 'verified');
  const oldDir = await f.content('Historical edition', { kind: 'edit', sourceNoteId: f.noteId, images: [], cover: 'image.png' });
  const old = (await command(['ingest', oldDir], f.env)).json.taskId;
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='needs_review',verification_json=?,platform_note_id=? WHERE id=?").run(JSON.stringify({ matched: false }), f.noteId, old); db.close();
  const queued = await f.queued('Next unrelated note');
  assert.match((await command(['run', queued.id], f.env)).stderr, /Account is blocked/);
  const retired = await command(['supersede', old, '--replacement-task', f.id, '--reason', 'Imported duplicate is covered by the verified current task'], f.env);
  assert.equal(retired.json.state, 'superseded', JSON.stringify(retired)); assert.equal(retired.json.verified, false);
  const history = (await command(['show', old], f.env)).json;
  assert.equal(history.task.verification.matched, false);
  assert.equal(history.events.filter(e => e.event === 'superseded').length, 1);
  const repeated = await command(['supersede', old, '--replacement-task', f.id, '--reason', 'Same retirement'], f.env);
  assert.equal(repeated.json.state, 'superseded', JSON.stringify(repeated));
  assert.equal((await command(['show', old], f.env)).json.events.filter(e => e.event === 'superseded').length, 1);
  assert.notEqual((await command(['approve', old], f.env)).code, 0);
  assert.equal((await command(['run', queued.id], f.env)).json.state, 'verified');
});

test('supersession rejects a changed platform note or an unverified successor', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  await command(['run', f.id], f.env);
  const oldDir = await f.content('Old edition', { kind: 'edit', sourceNoteId: f.noteId, images: [] });
  const old = (await command(['ingest', oldDir], f.env)).json.taskId;
  const state = await platform(f.env); state.notes[0].cover.url += '-changed';
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify(state));
  const changed = await command(['supersede', old, '--replacement-task', f.id, '--reason', 'Incorrect assumption'], f.env);
  assert.notEqual(changed.code, 0); assert.match(changed.stderr, /replacement note changed/);
  assert.equal((await command(['show', old], f.env)).json.task.state, 'draft');
  const other = await f.queued('Unverified successor');
  const unavailable = await command(['supersede', old, '--replacement-task', other.id, '--reason', 'Unverified successor'], f.env);
  assert.notEqual(unavailable.code, 0); assert.match(unavailable.stderr, /verified replacement/);
});

test('repair-cover retries idempotently on same note_id without fingerprint deadlock and rejects video/images', async t => {
  const f = await fixture(t);
  const noteId = '00000000000000000000000b';
  const original = {
    noteId,
    title: 'Original title',
    body: 'Original caption',
    topics: [{ id: 't1', name: '城市漫步' }],
    imageCount: 0,
    mediaType: 'video',
    videoPresent: true,
    video: { src: 'https://example.invalid/source.mp4', duration: 30.5 },
    cover: { url: 'https://example.invalid/default-cover.jpg' },
    verification: { title: true, body: true, nativeTopics: true, imageCount: true },
  };
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ notes: [original], writes: 0 }));
  const pkgDir = await f.content('Cover repair', {
    kind: 'edit',
    sourceNoteId: noteId,
    title: 'Original title',
    body: 'Original caption',
    topics: ['城市漫步'],
    images: [],
    cover: 'image.png',
  });

  // Fail once before submission due to cover_preview_mismatch -> needs_review
  const first = await command(['repair-cover', '--package', pkgDir], { ...f.env, FAKE_MODE: 'cover-preview-mismatch' });
  assert.equal(first.code, 1);
  assert.equal(first.json.state, 'needs_review');
  assert.equal(first.json.errorCode, 'cover_preview_mismatch');
  assert.equal((await platform(f.env)).writes, 0);

  // Idempotent retry on identical fingerprint supersedes stuck task and succeeds cleanly
  const second = await command(['repair-cover', '--package', pkgDir], f.env);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.json.state, 'verified');
  assert.equal(second.json.noteId, noteId);
  assert.equal((await command(['show', first.json.taskId], f.env)).json.task.state, 'superseded');

  // Re-running repair-cover even after verified is still idempotent and not deadlocked
  const third = await command(['repair-cover', '--package', pkgDir], f.env);
  assert.equal(third.code, 0, third.stderr);
  assert.equal(third.json.state, 'verified');
  assert.equal((await command(['show', second.json.taskId], f.env)).json.task.state, 'superseded');

  // Live-note builder from --note-id + --cover without local manifest
  const extraCover = path.join(f.root, 'extra-cover.png');
  await fs.writeFile(extraCover, png);
  const liveBuilt = await command(['repair-cover', '--account', 'demo', '--note-id', noteId, '--cover', extraCover, '--force'], f.env);
  assert.equal(liveBuilt.code, 0, liveBuilt.stderr);
  assert.equal(liveBuilt.json.state, 'verified');

  // Reject video/images flags strictly
  const badVideo = await command(['repair-cover', '--package', pkgDir, '--video', '/tmp/v.mp4'], f.env);
  assert.notEqual(badVideo.code, 0);
  assert.match(badVideo.stderr, /never accepts video or images/);
});

test('approve permits cover-only mismatch retry without --force while keeping publish safety strict', async t => {
  const f = await videoEdit(t, { coverOnly: true });
  const failedCover = await command(['run', f.id], { ...f.env, FAKE_MODE: 'cover-preview-mismatch' });
  assert.equal(failedCover.json.state, 'needs_review');
  const retried = await command(['approve', f.id, '--authorization', 'Retry failed cover'], f.env);
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(retried.json.state, 'queued');

  const pub = await f.queued('Strict publish');
  await command(['run', pub.id], { ...f.env, FAKE_MODE: 'unknown' });
  assert.equal((await command(['show', pub.id], f.env)).json.task.state, 'needs_review');
  const blocked = await command(['approve', pub.id, '--authorization', 'Attempt skip'], f.env);
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.stderr, /reconcile the attempt or pass force/);
});

test('drafts audit and prune honor active-task and explicit whitelists and write 0o600 receipt', async t => {
  const f = await fixture(t);
  await f.queued('Active Task Title');
  const done = await f.queued('Published Title');
  await command(['run', done.id], f.env);

  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({
    notes: [],
    writes: 1,
    drafts: [
      { id: 's:keep_by_active', type: 'video', title: 'Active Task Title', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:keep_by_flag', type: 'video', title: 'Keep Me ID', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:keep_by_title', type: 'video', title: 'Keep By Flag Title', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:stale_published', type: 'video', title: 'Published Title', updated_at: '2026-12-01T00:00:00Z' },
      { id: 's:stale_untitled', type: 'video', title: '(untitled)', updated_at: '2026-12-01T00:00:00Z' },
    ],
  }));

  const audit = await command([
    'drafts', 'audit', '--account', 'demo', '--type', 'video',
    '--keep-id', 's:keep_by_flag', '--keep-title', 'Keep By Flag Title',
  ], f.env);
  assert.equal(audit.code, 0, audit.stderr);
  assert.equal(audit.json.keepCount, 3);
  assert.equal(audit.json.pruneCandidateCount, 2);

  // Dry-run prune leaves all 5 drafts untouched
  const preview = await command([
    'drafts', 'prune', '--account', 'demo', '--type', 'video',
    '--keep-id', 's:keep_by_flag', '--keep-title', 'Keep By Flag Title',
  ], f.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(preview.json.dryRun, true);
  assert.equal(preview.json.wouldDeleteCount, 2);
  assert.equal((await platform(f.env)).drafts.length, 5);

  // Missing explicit keep-id refuses to prune with --apply
  const missingKeep = await command([
    'drafts', 'prune', '--account', 'demo', '--type', 'video', '--keep-id', 's:does_not_exist', '--apply',
  ], f.env);
  assert.notEqual(missingKeep.code, 0);
  assert.match(missingKeep.stderr, /whitelisted draft IDs were not found/);
  assert.equal((await platform(f.env)).drafts.length, 5);

  // --apply removes only non-whitelisted drafts and writes 0o600 receipt
  const applied = await command([
    'drafts', 'prune', '--account', 'demo', '--type', 'video',
    '--keep-id', 's:keep_by_flag', '--keep-title', 'Keep By Flag Title', '--apply',
  ], f.env);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.json.deletedCount, 2);
  assert.equal(applied.json.keptVerified, true);
  const st = await fs.stat(applied.json.receiptPath);
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal((await platform(f.env)).drafts.length, 3);
});

test('executeBatch stops immediately and auto-pauses queue on -14000 quota and captcha breakpoints', async t => {
  for (const [mode, expectedKind] of [['daily-quota', 'daily_quota_exceeded'], ['captcha', 'verification_required']]) {
    const f = await fixture(t);
    const first = await f.queued('Batch item 1');
    const second = await f.queued('Batch item 2');

    const batch = await command(['run-batch', '--account', 'demo', '--limit', '5'], { ...f.env, FAKE_MODE: mode });
    assert.equal(batch.code, 1);
    assert.equal(batch.json.results.length, 1);
    assert.equal(batch.json.stoppedByBreakpoint.kind, expectedKind);
    assert.equal(batch.json.results[0].queuePaused, true);

    assert.equal((await command(['show', first.id], f.env)).json.task.state, 'needs_review');
    assert.equal((await command(['show', second.id], f.env)).json.task.state, 'paused');

    const cp = await command(['checkpoint', '--account', 'demo'], f.env);
    assert.equal(cp.code, 0, cp.stderr);
    assert.equal(cp.json.paused, true);
    assert.equal(cp.json.executableNow, 0);
    assert.equal(cp.json.blockers.length, 1);
    assert.equal(cp.json.latestBreakpoint.kind, expectedKind);
    assert.ok(cp.json.nextActions.length >= 1);
  }
});

test('Regression (SM-013 & SM-025): update CAS guards reject stale attemptId/state, and repair-cover recovers dead preflight-crashed running tasks while blocking live PIDs', async t => {
  const { Controller } = await import('../src/lib/controller.mjs');
  const f = await fixture(t);
  const noteId = '00000000000000000000000c';
  const original = {
    noteId,
    title: 'Original CAS title',
    body: 'Original caption',
    topics: [{ id: 't1', name: '城市漫步' }],
    imageCount: 0,
    mediaType: 'video',
    videoPresent: true,
    video: { src: 'https://example.invalid/source-cas.mp4', duration: 22.0 },
    cover: { url: 'https://example.invalid/default-cas-cover.jpg' },
    verification: { title: true, body: true, nativeTopics: true, imageCount: true },
  };
  await fs.writeFile(f.env.FAKE_OPENCLI_STATE, JSON.stringify({ notes: [original], writes: 0 }));

  const pkgDir = await f.content('Cover orphan recovery', {
    kind: 'edit',
    sourceNoteId: noteId,
    title: 'Original CAS title',
    body: 'Original caption',
    topics: ['城市漫步'],
    images: [],
    cover: 'image.png',
  });

  const firstIngest = await command(['ingest', pkgDir], f.env);
  assert.equal(firstIngest.code, 0, firstIngest.stderr);
  const tid = firstIngest.json.taskId;

  // 1) SM-013: update() CAS guard rejects stale attemptId or mismatched expectedStates
  const dbPath = path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite');
  const db = openDatabase(dbPath);
  db.prepare("UPDATE tasks SET state='running', attempt_id='attempt_v2', runner_pid=99999991, write_started_at=NULL WHERE id=?").run(tid);
  db.close();

  const ctrl = new Controller(f.env.XHS_OPS_HOME);
  assert.throws(
    () => ctrl.update(tid, 'failed', { last_error: 'stale' }, 'stale_fail', {}, { expectedAttemptId: 'attempt_v1' }),
    /changed concurrently/i,
  );
  assert.throws(
    () => ctrl.update(tid, 'failed', { last_error: 'wrong state' }, 'stale_fail', {}, { expectedStates: ['queued'] }),
    /changed concurrently/i,
  );
  assert.equal((await command(['show', tid], f.env)).json.task.state, 'running');

  // 2) SM-025a: If runner_pid is LIVE (process.pid), allowCoverRetry MUST still refuse superseding
  const dbLive = openDatabase(dbPath);
  dbLive.prepare('UPDATE tasks SET runner_pid=? WHERE id=?').run(process.pid, tid);
  dbLive.close();
  const blockedLive = await command(['repair-cover', '--package', pkgDir], f.env);
  assert.notEqual(blockedLive.code, 0);
  assert.match(blockedLive.stderr, /still running/);

  // 3) SM-025b: If runner_pid and adapter_pid are BOTH dead and write_started_at is NULL (crashed preflight worker),
  // repair-cover supersedes the dead orphan cleanly and verifies the cover edit
  const dbDead = openDatabase(dbPath);
  dbDead.prepare('UPDATE tasks SET runner_pid=99999991, adapter_pid=NULL, write_started_at=NULL WHERE id=?').run(tid);
  dbDead.close();
  const recovered = await command(['repair-cover', '--package', pkgDir], f.env);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(recovered.json.state, 'verified');
  const supersededShow = (await command(['show', tid], f.env)).json;
  assert.equal(supersededShow.task.state, 'superseded');
  assert.equal(supersededShow.events.at(-1).payload.preflightOrphanRecovered, true);
});

test('deleted_manuscript_requires_republish (including raw 原内容已删除 & code=-9129 此草稿原笔记不可用) fails edit fast without locking account queue for fresh republish', async t => {
  for (const mode of ['deleted-manuscript', 'deleted-original-content-raw', 'deleted-draft-note-unavailable-9129']) {
    const f = await videoEdit(t, { cover: true });
    const rejected = await command(['run', f.id], { ...f.env, FAKE_MODE: mode });
    assert.equal(rejected.code, 1);
    assert.equal(rejected.json.state, 'failed');
    assert.equal(rejected.json.errorCode, 'deleted_manuscript_requires_republish');

    const show = (await command(['show', f.id], f.env)).json;
    assert.equal(show.task.state, 'failed');
    assert.equal(show.task.phase, 'deleted_manuscript_requires_republish');
    assert.equal(show.task.last_error_detail.republishRequired, true);

    // Account write lease is released cleanly, so a fresh replacement publish proceeds immediately without manual reconcile
    const replacement = await f.queued('Compliant v2', { replacesNoteId: f.noteId });
    const pubRes = await command(['run', replacement.id], f.env);
    assert.equal(pubRes.code, 0, pubRes.stderr);
    assert.equal(pubRes.json.state, 'verified');
  }
});

test('security_rate_limit_300013 and note_edit_cap_100024 fail edit cleanly and release account write lease', async t => {
  for (const [mode, expectedCode, detailFlag] of [
    ['security-rate-limit-300013', 'security_rate_limit_300013', 'securityRateLimit'],
    ['note-edit-cap-100024', 'note_edit_cap_100024', 'noteEditCapReached'],
  ]) {
    const f = await videoEdit(t, { cover: true });
    const rejected = await command(['run', f.id], { ...f.env, FAKE_MODE: mode });
    assert.equal(rejected.code, 1);
    assert.equal(rejected.json.state, 'failed');
    assert.equal(rejected.json.errorCode, expectedCode);

    const show = (await command(['show', f.id], f.env)).json;
    assert.equal(show.task.state, 'failed');
    assert.equal(show.task.phase, expectedCode);
    assert.equal(show.task.last_error_detail[detailFlag], true);

    if (mode === 'security-rate-limit-300013') {
      assert.equal(rejected.json.queuePaused, true);
      assert.equal(rejected.json.breakpoint.kind, 'security_rate_limit_300013');
    } else {
      const replacement = await f.queued('Follow-up publish');
      const pubRes = await command(['run', replacement.id], f.env);
      assert.equal(pubRes.code, 0, pubRes.stderr);
      assert.equal(pubRes.json.state, 'verified');
    }
  }
});

test('single-session inline edit baseline + observedNote readback and identity TTL cache eliminate redundant readNote/account spawns', async t => {
  const f = await videoEdit(t, { cover: true });
  const readLog = path.join(f.root, 'inline-reads.log');
  const env = {
    ...f.env,
    FAKE_READ_LOG: readLog,
    FAKE_INLINE_SESSION: '1',
    XHS_OPS_INLINE_EDIT_BASELINE: '1',
    XHS_OPS_IDENTITY_TTL_SEC: '900',
  };
  const res = await command(['run', f.id], env);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.json.state, 'verified');
  assert.equal(res.json.verification.checks.videoReplacement, true);
  assert.equal(res.json.verification.checks.customCover, true);
  // Zero separate steward-read-note subprocess spawns occurred!
  await assert.rejects(() => fs.stat(readLog));
  // Baseline note was durably captured from selected progress event
  const shown = (await command(['show', f.id], env)).json;
  assert.equal(shown.task.baseline_note.noteId, f.noteId);
  // Identity cache file exists with 0o600 permissions
  const idCacheSt = await fs.stat(path.join(env.XHS_OPS_HOME, 'identity-cache.json'));
  assert.equal(idCacheSt.mode & 0o777, 0o600);
});

test('ingest blocks duplicate republish for the same replacesNoteId or active catalog episode until superseded/cancelled', async t => {
  const f = await fixture(t);
  const originNoteId = '6b26b6ec000000000b006806';
  const midNoteId = '6b284d1500000000280121f8';

  // 1) First republish package for originNoteId succeeds; exact-fingerprint re-ingest remains idempotent
  const dirV1 = await f.content('Republish Ep04 v1', {
    replacesNoteId: originNoteId,
    seriesId: 'vertigo_en_s01',
    episode: '04',
    contentType: 'video',
  });
  const ing1 = await command(['ingest', dirV1], f.env);
  assert.equal(ing1.code, 0, ing1.stderr);
  const ing1Dup = await command(['ingest', dirV1], f.env);
  assert.equal(ing1Dup.code, 0, ing1Dup.stderr);
  assert.equal(ing1Dup.json.duplicate, true);
  assert.equal(ing1Dup.json.taskId, ing1.json.taskId);

  // 2) Different package/slug trying to replace the same originNoteId is blocked while v1 is active
  const dirV2 = await f.content('Republish Ep04 v2', {
    body: 'Updated compliant bilingual copy without persona prefix.',
    replacesNoteId: originNoteId,
    seriesId: 'vertigo_en_s01',
    episode: '04',
    contentType: 'video',
  });
  const blockedByTask = await command(['ingest', dirV2], f.env);
  assert.notEqual(blockedByTask.code, 0);
  assert.match(blockedByTask.stderr, /Duplicate republish blocked/);

  // Cancelling v1 unblocks v2 unless catalog_notes already records another active note for (seriesId, episode)
  const cancelRes = await command(['cancel', ing1.json.taskId, '--reason', 'Superseded before publish'], f.env);
  assert.equal(cancelRes.code, 0, cancelRes.stderr);

  // 3) Simulate an ad-hoc live replacement note already imported in catalog_notes for (vertigo_en_s01, 04)
  const { importInventory } = await import('../src/lib/catalog.mjs');
  const dbCat = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  importInventory(dbCat, {
    account: 'demo',
    accountUserId: 'demo-user-001',
    notes: [
      { id: originNoteId, title: 'Old takedown Ep04', published_at: '2026-12-20T00:55:00+08:00' },
      { id: midNoteId, title: 'Ad-hoc republish Ep04', published_at: '2026-12-21T05:48:00+08:00' },
    ],
  });
  dbCat.close();
  assert.equal(
    (
      await command(
        ['catalog', 'set', midNoteId, '--account', 'demo', '--series', 'vertigo_en_s01', '--episode', '04', '--content-type', 'video'],
        f.env,
      )
    ).code,
    0,
  );

  const blockedByCatalog = await command(['ingest', dirV2], f.env);
  assert.notEqual(blockedByCatalog.code, 0);
  assert.match(blockedByCatalog.stderr, /active catalog note 6b284d1500000000280121f8/);

  // Once midNoteId is consolidated as superseded, republish v2 is permitted
  const consRes = await command(
    [
      'catalog',
      'consolidate',
      originNoteId,
      '--account',
      'demo',
      '--superseded-note-id',
      midNoteId,
      '--reason',
      'Deleted transitional duplicate before canonical republish',
    ],
    f.env,
  );
  assert.equal(consRes.code, 0, consRes.stderr);

  const unblocked = await command(['ingest', dirV2], f.env);
  assert.equal(unblocked.code, 0, unblocked.stderr);
  assert.ok(unblocked.json.taskId);
});

test('completeReadback verifies idempotent cover-only edit via pixel SSIM even on /spectrum/1040g0k0 1440x1080 CDN URLs while rejecting mismatched raw frames', async t => {
  const { Controller } = await import('../src/lib/controller.mjs');
  const f = await videoEdit(t, { coverOnly: true });
  const ctrl = new Controller(f.env.XHS_OPS_HOME);
  const db = openDatabase(path.join(f.env.XHS_OPS_HOME, 'xhs-ops.sqlite'));
  db.prepare("UPDATE tasks SET state='running', attempt_id='attempt_idem', baseline_note_json=?, write_started_at=? WHERE id=?")
    .run(JSON.stringify(f.original), new Date().toISOString(), f.id);
  db.close();
  const runningTask = ctrl.show(f.id).task;
  const observedSame1080CoverUrl = {
    ...f.original,
    title: runningTask.title,
    body: runningTask.body,
    topics: [{ id: 'topic-1', name: '城市漫步' }],
    cover: { url: 'https://example.invalid/spectrum/1040g0k03292jp9gmk4004a1kl747opdamda56ng' },
  };
  const publication = {
    cover: {
      selectionVerified: true,
      confirmationClicked: true,
      identityVerifiedAfterSave: true,
      preCoverSource: observedSame1080CoverUrl.cover.url,
      source: 'blob:same-cover-preview',
    },
  };
  const rawFrameRejected = await ctrl.completeReadback(runningTask, f.noteId, publication, {
    observedNote: observedSame1080CoverUrl,
    remoteCoverVerifier: async () => ({ method: 'image-ssim', threshold: 0.92, score: 0.241, matched: false }),
  });
  assert.equal(rawFrameRejected.ok, false);
  assert.equal(rawFrameRejected.state, 'needs_review');
  assert.equal(rawFrameRejected.verification.checks.customCover, false);

  const res = await ctrl.completeReadback(ctrl.show(f.id).task, f.noteId, publication, {
    observedNote: observedSame1080CoverUrl,
    remoteCoverVerifier: async () => ({ method: 'image-ssim', threshold: 0.92, score: 0.994, matched: true }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'verified');
  assert.equal(res.verification.checks.customCover, true);
  assert.equal(res.verification.limits.customCover, 'selection-confirmed-and-platform-cover-ssim-matched');
});


