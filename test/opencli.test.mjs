import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  browserArgsFor,
  deleteDraft,
  editArgs,
  publishArgs,
  readDrafts,
  resolveTrace,
  resolveWindow,
  runOpencli,
} from '../src/lib/opencli.mjs';
import { createProgressReader, PROGRESS_PREFIX } from '../src/lib/progress.mjs';
const base = { body:'Caption', title:'Example', topics:['城市漫步'], source_note_id:'000000000000000000000001', images:[] };
test('an edit retains original media when no replacement is frozen', () => {
  const args = editArgs(base); assert.equal(args.includes('--images'),false); assert.equal(args[args.indexOf('--topics')+1],'城市漫步');
});
test('image replacement keeps the complete frozen order', () => {
  const args = editArgs({...base,images:[{path:'/tmp/one.jpg'},{path:'/tmp/two.jpg'}]});
  assert.equal(args[args.indexOf('--images')+1],'/tmp/one.jpg,/tmp/two.jpg');
});
test('image paths containing commas use a JSON array without changing the legacy delimiter', () => {
  const images = [{path:'/tmp/one,two.jpg'},{path:'/tmp/three.jpg'}];
  const publish = publishArgs({...base,images});
  const edit = editArgs({...base,images});
  assert.equal(publish[publish.indexOf('--images')+1],JSON.stringify(images.map(image=>image.path)));
  assert.equal(edit[edit.indexOf('--images')+1],JSON.stringify(images.map(image=>image.path)));
  const legacy = editArgs({...base,images:[{path:'/tmp/one.jpg'},{path:'/tmp/two.jpg'}]});
  assert.equal(legacy[legacy.indexOf('--images')+1],'/tmp/one.jpg,/tmp/two.jpg');
});
test('video publisher uses the separate video and cover controls', () => {
  const args=publishArgs({...base,video:{path:'/tmp/clip.mp4'},cover:{path:'/tmp/cover.jpg'}});
  assert.equal(args[1],'steward-publish'); assert.equal(args.includes('--images'),false);
  assert.equal(args[args.indexOf('--video')+1],'/tmp/clip.mp4'); assert.equal(args[args.indexOf('--cover')+1],'/tmp/cover.jpg');
});
test('video edit replaces the original media on the same note', () => {
  const args=editArgs({...base,images:[],video:{path:'/tmp/clip.mp4'},cover:{path:'/tmp/cover.png'}});
  assert.equal(args[1],'edit-note');
  assert.equal(args[2],'000000000000000000000001');
  assert.equal(args[args.indexOf('--video')+1],'/tmp/clip.mp4');
  assert.equal(args[args.indexOf('--cover')+1],'/tmp/cover.png');
  assert.equal(args.includes('--images'),false);
});
test('prepare-only keeps the explicit composer and declarations are opt-in', () => {
  const args = publishArgs({ ...base, images: [{ path: '/tmp/image.png' }], declarations: { original: true, aiGenerated: false } },
    { prepareOnly: true, keepTab: true });
  assert.equal(args[args.indexOf('--prepare-only') + 1], 'true');
  assert.equal(args[args.indexOf('--keep-tab') + 1], 'true');
  assert.equal(args[args.indexOf('--original') + 1], 'true');
  assert.equal(args[args.indexOf('--ai-declaration') + 1], 'false');
  assert.equal(publishArgs({ ...base, images: [] }).includes('--original'), false);
  assert.throws(() => editArgs({ ...base, declarations: { original: 'true' } }), /must be a boolean/);
});

test('queued edits forward the configured cover wait and validate its range', () => {
  const previous = process.env.XHS_OPS_COVER_TIMEOUT;
  try {
    process.env.XHS_OPS_COVER_TIMEOUT = '240';
    const args = editArgs({ ...base, cover: { path: '/tmp/cover.png' } });
    assert.equal(args.includes('--video'), false);
    assert.equal(args[args.indexOf('--cover-timeout') + 1], '240');
    process.env.XHS_OPS_COVER_TIMEOUT = '901';
    assert.throws(() => editArgs(base), /between 10 and 900/);
  } finally {
    if (previous == null) delete process.env.XHS_OPS_COVER_TIMEOUT;
    else process.env.XHS_OPS_COVER_TIMEOUT = previous;
  }
});
test('progress decoding handles UTF-8, a trailing record and malformed or oversized lines', () => {
  const events = [], diagnostics = [];
  const reader = createProgressReader(event => events.push(event), value => diagnostics.push(value));
  const bytes = Buffer.from(`${PROGRESS_PREFIX}${JSON.stringify({ phase: 'uploading', detail: { label: '图片' } })}\n`);
  const split = bytes.indexOf(Buffer.from('图')) + 1;
  reader.write(bytes.subarray(0, split));
  reader.write(bytes.subarray(split));
  reader.write(Buffer.from(`${PROGRESS_PREFIX}{bad}\n${PROGRESS_PREFIX}{"phase":"not-real"}\n`));
  reader.write(Buffer.from(`${PROGRESS_PREFIX}${'x'.repeat(20_000)}\nplain diagnostic\n`));
  reader.write(Buffer.from(`${PROGRESS_PREFIX}{"phase":"prepared"}`));
  reader.end();
  assert.deepEqual(events.map(event => event.phase), ['uploading', 'prepared']);
  assert.equal(events[0].detail.label, '图片');
  assert.match(diagnostics.join(''), /malformed/);
  assert.match(diagnostics.join(''), /invalid/);
  assert.match(diagnostics.join(''), /oversized/);
  assert.match(diagnostics.join(''), /plain diagnostic/);
});
test('controller timeout propagates to the browser command timeout', async () => {
  const previous = process.env.XHS_OPS_OPENCLI_BIN;
  process.env.XHS_OPS_OPENCLI_BIN = process.execPath;
  try {
    const result = await runOpencli(
      ['-e', 'console.log(JSON.stringify({timeout:process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT}))'],
      { timeoutMs: 120000 },
    );
    assert.equal(result.exitCode,0);
    assert.equal(result.json.timeout,'115');
  } finally {
    if (previous == null) delete process.env.XHS_OPS_OPENCLI_BIN;
    else process.env.XHS_OPS_OPENCLI_BIN = previous;
  }
});

test('runOpencli decodes split progress events from stderr without contaminating stdout', async () => {
  const previous = process.env.XHS_OPS_OPENCLI_BIN;
  process.env.XHS_OPS_OPENCLI_BIN = process.execPath;
  const events = [];
  try {
    const script = `const p='@@REDNOTE_PROGRESS@@'; process.stdout.write(JSON.stringify({ok:true})+'\\n'); process.stderr.write(p+'{"phase":"upload'); setTimeout(()=>process.stderr.write('ing","detail":{"index":1}}\\n'+p+'{"phase":"prepared"}\\n'),5);`;
    const result = await runOpencli(['-e', script], { timeoutMs: 5000, onProgress: event => events.push(event) });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json, { ok: true });
    assert.deepEqual(events.map(event => event.phase), ['uploading', 'prepared']);
    assert.equal(result.progress.length, 2);
  } finally {
    if (previous == null) delete process.env.XHS_OPS_OPENCLI_BIN;
    else process.env.XHS_OPS_OPENCLI_BIN = previous;
  }
});

test('a progress persistence failure terminates the one adapter process', async () => {
  const previous = process.env.XHS_OPS_OPENCLI_BIN;
  process.env.XHS_OPS_OPENCLI_BIN = process.execPath;
  let callbacks = 0;
  try {
    const script = `process.stderr.write('@@REDNOTE_PROGRESS@@{"phase":"prepared"}\\n'); setInterval(()=>{},1000);`;
    const result = await runOpencli(['-e', script], { timeoutMs: 5000, onProgress: () => {
      callbacks++;
      throw new Error('synthetic storage unavailable');
    } });
    assert.equal(result.exitCode, -1);
    assert.equal(result.timedOut, false);
    assert.match(result.stderr, /Progress persistence failed: synthetic storage unavailable/);
    assert.equal(callbacks, 1);
  } finally {
    if (previous == null) delete process.env.XHS_OPS_OPENCLI_BIN;
    else process.env.XHS_OPS_OPENCLI_BIN = previous;
  }
});

test('window and trace routing honors precedence, normalizes aliases and rejects invalid modes', () => {
  const keys = ['XHS_OPS_WINDOW', 'XHS_OPS_READ_WINDOW', 'XHS_OPS_WRITE_WINDOW', 'XHS_OPS_TRACE'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    assert.equal(resolveWindow('read'), 'background');
    process.env.XHS_OPS_WINDOW = 'foreground';
    assert.equal(resolveWindow('read'), 'foreground');
    assert.equal(resolveWindow('write'), 'foreground');
    process.env.XHS_OPS_READ_WINDOW = 'background';
    assert.equal(resolveWindow('read'), 'background');
    assert.equal(resolveWindow('write'), 'foreground');
    assert.equal(resolveWindow('write', 'background'), 'background');
    assert.throws(() => resolveWindow('read', 'minimized'), /background or foreground/);

    process.env.XHS_OPS_TRACE = '1';
    assert.equal(resolveTrace('write'), 'on');
    assert.equal(resolveTrace('read'), null);
    assert.equal(resolveTrace('write', 'false'), 'off');
    assert.equal(resolveTrace('write', 'retain-on-failure'), 'retain-on-failure');
    assert.throws(() => resolveTrace('write', 'verbose'), /off, on, or retain-on-failure/);

    process.env.XHS_OPS_TRACE = 'true';
    const writeArgs = browserArgsFor({ mode: 'write', keepTab: true });
    assert.deepEqual(writeArgs, ['--window', 'foreground', '--keep-tab', 'true', '--trace', 'on', '-f', 'json']);
  } finally {
    for (const k of keys) {
      if (saved[k] == null) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('publishArgs forwards upload and cover timeouts and validates their limits', () => {
  const args = publishArgs({ ...base, video: { path: '/tmp/v.mp4' }, cover: { path: '/tmp/c.png' } }, {
    window: 'foreground',
    uploadTimeout: 1800,
    coverTimeout: 900,
  });
  assert.equal(args[args.indexOf('--upload-timeout') + 1], '1800');
  assert.equal(args[args.indexOf('--cover-timeout') + 1], '900');
  assert.equal(args[args.indexOf('--window') + 1], 'foreground');
  assert.throws(() => publishArgs({ ...base, video: { path: '/tmp/v.mp4' } }, { uploadTimeout: 4000 }), /between 10 and 3600/);
});

test('readDrafts and deleteDraft invoke the expected OpenCLI draft commands', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-opencli-drafts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'platform.json');
  await fs.writeFile(statePath, JSON.stringify({
    drafts: [
      { id: 's:draft_keep_1', type: 'video', title: 'Keep draft' },
      { id: 's:draft_del_2', type: 'video', title: 'Delete draft' },
    ],
    writes: 0,
  }));
  const prevBin = process.env.XHS_OPS_OPENCLI_BIN;
  const prevState = process.env.FAKE_OPENCLI_STATE;
  process.env.XHS_OPS_OPENCLI_BIN = fileURLToPath(new URL('./fixtures/fake-opencli.mjs', import.meta.url));
  process.env.FAKE_OPENCLI_STATE = statePath;
  try {
    const readRes = await readDrafts('video', undefined, { window: 'foreground' });
    assert.equal(readRes.exitCode, 0);
    assert.equal(readRes.json.length, 2);

    const dryDel = await deleteDraft('s:draft_del_2', 'video', undefined, { execute: false, window: 'foreground' });
    assert.equal(dryDel.exitCode, 0);
    assert.equal(dryDel.json[0].status, 'dry-run');

    const execDel = await deleteDraft('s:draft_del_2', 'video', undefined, { execute: true, window: 'foreground' });
    assert.equal(execDel.exitCode, 0);
    assert.equal(execDel.json[0].deleted, true);

    const afterRead = await readDrafts('video', undefined, { window: 'foreground' });
    assert.deepEqual(afterRead.json.map(d => d.id), ['s:draft_keep_1']);
  } finally {
    if (prevBin == null) delete process.env.XHS_OPS_OPENCLI_BIN;
    else process.env.XHS_OPS_OPENCLI_BIN = prevBin;
    if (prevState == null) delete process.env.FAKE_OPENCLI_STATE;
    else process.env.FAKE_OPENCLI_STATE = prevState;
  }
});
