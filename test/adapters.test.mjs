import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import vm from 'node:vm';
import { validatePublishInput, attachFiles, submitOnce, selectPublishSurface, uploadStateScript, publishNote } from '../adapters/opencli/xiaohongshu/steward-publish.js';
import { creatorIdentityScript, readCreatorIdentity } from '../adapters/opencli/xiaohongshu/steward-account.js';
import { sameTopics, replaceImages, replaceVideo, readEditor, openEditor, submitEdit, replaceTopics, parseImagePaths, editUrl } from '../adapters/opencli/xiaohongshu/editor-helpers.mjs';
import { videoSourceChanged } from '../src/lib/media.mjs';
import { PROGRESS_PREFIX } from '../src/lib/progress.mjs';
import { assertCreatorLocation } from '../adapters/opencli/xiaohongshu/page-check.mjs';
import { __test__ as deleteNoteTest } from '../adapters/opencli/xiaohongshu/delete-note.js';
import { getRegistry } from '@jackwener/opencli/registry';
import { emptyStateScript } from '../adapters/opencli/xiaohongshu/inventory.js';
import '../adapters/opencli/xiaohongshu/edit-note.js';

function evaluate(source, context = {}) {
  const result = vm.runInNewContext(`(${source})`, context);
  return typeof result === 'function' ? result() : result;
}

test('page classification uses the observed path and ignores redirect query text', () => {
  assert.equal(assertCreatorLocation('https://creator.xiaohongshu.com/publish/update?id=abc&redirect=/captcha/login').pathname, '/publish/update');
  assert.throws(() => assertCreatorLocation('https://creator.xiaohongshu.com/website-login?redirect=/publish'),
    error => error.code === 'AUTH_REQUIRED');
  assert.throws(() => assertCreatorLocation('https://creator.xiaohongshu.com/website-login/captcha?redirect=/publish'),
    error => error.code === 'VERIFICATION_REQUIRED');
  assert.throws(() => assertCreatorLocation('https://example.invalid/?next=creator.xiaohongshu.com'), /left.*origin/);
  assert.throws(
    () => assertCreatorLocation('https://www.xiaohongshu.com/website-login/error?httpStatus=461&error_code=300013&error_msg=%E6%A3%80%E6%B5%8B%E5%88%B0%E5%BC%82%E5%B8%B8%E8%AE%BF%E9%97%AE'),
    error => error.code === 'SECURITY_RATE_LIMIT_300013',
  );
  assert.throws(
    () => assertCreatorLocation('https://creator.xiaohongshu.com/publish/update?error_code=300013'),
    error => error.code === 'SECURITY_RATE_LIMIT_300013',
  );
});

test('publish rejects mixed media and cover without video before browser use', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-adapters-'));
  try {
    const image = path.join(dir, 'cover.png');
    const video = path.join(dir, 'video.mp4');
    await fs.writeFile(image, 'synthetic image');
    await fs.writeFile(video, 'synthetic video');
    const args = { title: 'A walk', content: 'A quiet morning', topics: '旅行' };
    assert.throws(() => validatePublishInput({ ...args, images: image, video }), /either/);
    assert.throws(() => validatePublishInput({ ...args, images: image, cover: image }), /belongs/);
    assert.throws(() => validatePublishInput({ ...args, video, 'upload-timeout': 0 }), /timeout/);
    const actual = validatePublishInput({ ...args, video, cover: image });
    assert.equal(actual.video, video);
    assert.equal(actual.cover, image);
    assert.equal(actual.timeoutMs, 600_000);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('unknown upload failure never retries attachment', async () => {
  let calls = 0;
  const page = { setFileInput: async () => { calls++; throw new Error('Bridge connection lost'); } };
  await assert.rejects(attachFiles(page, ['/synthetic/video.mp4'], 'input'), /connection lost/);
  assert.equal(calls, 1);
});

test('prepare-only returns the observed composer without invoking submission', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-prepare-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'image.png');
  await fs.writeFile(image, 'synthetic image');
  let attached = 0, calls = 0;
  const snapshot = { url: 'https://creator.xiaohongshu.com/publish/publish', title: 'A walk',
    body: 'A quiet morning', topics: [], imageCount: 1, mediaType: 'image', images: [] };
  const responses = [snapshot.url, true, true,
    { pending: false, errors: [], imageCount: 1, videoPresent: false }, 'ready', 'found', snapshot];
  const page = {
    goto: async () => {}, wait: async () => {},
    setFileInput: async () => { attached++; },
    fillText: async (_selector, text) => ({ filled: true, verified: true, actual: text }),
    evaluate: async () => {
      calls++;
      if (!responses.length) throw new Error('Unexpected browser action after prepared snapshot');
      return responses.shift();
    },
  };
  const result = await publishNote(page, { title: snapshot.title, content: snapshot.body, images: image,
    topics: '', 'prepare-only': true });
  assert.equal(result[0].status, 'prepared');
  assert.equal(result[0].submitted, false);
  assert.equal(result[0].recovery.persistedDraftVerified, false);
  assert.equal(result[0].snapshot, snapshot);
  assert.equal(attached, 1);
  assert.equal(calls, 7);
});

test('a throwing submit handler never triggers another method or click', async () => {
  const calls = [];
  const host = {
    offsetParent: {}, getBoundingClientRect: () => ({ width: 120 }),
    hasAttribute: () => false, getAttribute: () => null,
    _onPublish: () => { calls.push('first'); throw new Error('ambiguous submit'); },
    onPublish: () => calls.push('second'),
  };
  const page = { evaluate: source => evaluate(source, { document: { querySelectorAll: selector => selector === 'xhs-publish-btn' ? [host] : [{ click: () => calls.push('button') }] } }) };
  await assert.rejects(submitOnce(page), /ambiguous submit/);
  assert.deepEqual(calls, ['first']);
});

test('native topics need exact names and platform IDs; empty removes all', () => {
  assert.equal(sameTopics([{ id: 'topic-1', name: '旅行' }], ['旅行']), true);
  assert.equal(sameTopics([{ name: '旅行' }], ['旅行']), false);
  assert.equal(sameTopics([{ id: 'topic-1', name: '#旅行' }], ['旅行']), false);
  assert.equal(sameTopics([], []), true);
  assert.equal(sameTopics([{ id: 'topic-1', name: '旅行' }], []), false);
});

function topicPage(t, getCandidates) {
  let now = 0;
  let searches = 0;
  let selected;
  t.mock.method(Date, 'now', () => now);
  const paragraph = (textContent, native = false) => ({
    textContent,
    querySelector: () => native ? { id: 'prior' } : null,
  });
  const paragraphs = [paragraph('Frozen body'), paragraph('Prior topic', true)];
  const editor = {
    offsetParent: {},
    focus: () => {},
    querySelectorAll: () => paragraphs,
    get lastElementChild() { return paragraphs.at(-1); },
  };
  const page = {
    wait: async ({ time }) => { now += time * 1000; },
    pressKey: async key => {
      if (key === 'Enter') paragraphs.push(paragraph(''));
      if (key === 'Backspace') selected.textContent = '';
    },
    insertText: async text => { paragraphs.at(-1).textContent = '#' + text; },
    evaluate: async source => {
      if (source.includes("document.querySelectorAll('button')")) {
        searches++;
        return true;
      }
      if (source.includes('creator-editor-topic-container')) {
        const candidate = getCandidates(searches, now);
        if (candidate.ok) paragraphs[paragraphs.length - 1] = paragraph('Native topic', true);
        return candidate;
      }
      if (source.includes('range.selectNodeContents')) {
        return vm.runInNewContext(source, {
          document: {
            querySelectorAll: () => [editor],
            createRange: () => ({ selectNodeContents: node => { selected = node; }, collapse: () => {} }),
          },
          window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
        });
      }
      throw new Error('Unexpected browser operation');
    },
  };
  return { page, paragraphs, searches: () => searches };
}

test('a full empty wait retries the search and clears its query before selection', async t => {
  const fixture = topicPage(t, searches => searches === 1
    ? { ok: false, items: [] }
    : { ok: true, items: ['#痛经'] });
  await replaceTopics(fixture.page, ['痛经']);
  assert.equal(fixture.searches(), 2);
  assert.deepEqual(fixture.paragraphs.map(p => p.textContent).filter(Boolean),
    ['Frozen body', 'Prior topic', 'Native topic']);
});

test('a nonmatching list is not retried after the renderer empties', async t => {
  const fixture = topicPage(t, (_searches, now) =>
    ({ ok: false, items: now < 2000 ? ['#Unrelated'] : [] }));
  await assert.rejects(replaceTopics(fixture.page, ['痛经']), /Visible suggestions: #Unrelated/);
  assert.equal(fixture.searches(), 1);
  assert.deepEqual(fixture.paragraphs.map(p => p.textContent).filter(Boolean), ['Frozen body', 'Prior topic']);
});

test('three empty searches leave the existing body and native topics intact', async t => {
  const fixture = topicPage(t, () => ({ ok: false, items: [] }));
  await assert.rejects(replaceTopics(fixture.page, ['痛经']), /Visible suggestions: none/);
  assert.equal(fixture.searches(), 3);
  assert.deepEqual(fixture.paragraphs.map(p => p.textContent).filter(Boolean), ['Frozen body', 'Prior topic']);
});

test('skipped secondary topics are stripped cleanly when Enter does not add a new paragraph', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const makeTextNode = (initial) => {
    const node = {
      nodeType: 3,
      nodeValue: initial,
      isConnected: true,
      deleteData(start, count) {
        node.nodeValue = node.nodeValue.slice(0, start) + node.nodeValue.slice(start + count);
      },
    };
    return node;
  };
  const tailText = makeTextNode('科普仅供参考，不替代线下面诊。');
  const lastP = {
    childNodes: [tailText],
    get textContent() { return lastP.childNodes.map(n => n.nodeValue ?? '').join(''); },
    set textContent(v) { tailText.nodeValue = v; },
    querySelector: () => null,
  };
  const paragraphs = [lastP];
  const editor = {
    offsetParent: {},
    focus: () => {},
    dispatchEvent: () => true,
    querySelectorAll: () => paragraphs,
    get lastElementChild() { return paragraphs.at(-1); },
  };
  let activeRange = null;
  let currentTopicQuery = '';
  const page = {
    wait: async ({ time }) => { now += time * 1000; },
    pressKey: async (key) => {
      // Simulate Enter failing to create a new <p>, and Backspace succeeding only on exact range.
      if (key === 'Backspace' && activeRange?.node === tailText) {
        tailText.deleteData(activeRange.start, activeRange.end - activeRange.start);
        activeRange = null;
      }
    },
    insertText: async (text) => {
      currentTopicQuery = text;
      tailText.nodeValue += `#${text}`;
    },
    evaluate: async (source) => {
      if (source.includes("document.querySelectorAll('button')")) return true;
      if (source.includes('creator-editor-topic-container')) {
        if (currentTopicQuery === '医学科普') {
          tailText.nodeValue = tailText.nodeValue.replace(/#医学科普$/, '');
          return { ok: true, chosenName: '医学科普', items: ['#医学科普'] };
        }
        return { ok: false, items: [] };
      }
      if (source.includes('range.selectNodeContents')) {
        return vm.runInNewContext(source, {
          document: {
            querySelectorAll: () => [editor],
            createRange: () => ({
              selectNodeContents: () => {},
              collapse: () => {},
              setStart: (node, start) => { activeRange = { node, start, end: start }; },
              setEnd: (_node, end) => { if (activeRange) activeRange.end = end; },
            }),
          },
          window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
        });
      }
      throw new Error('Unexpected browser operation');
    },
  };
  const chosen = await replaceTopics(page, ['医学科普', '长途飞行必看', '纸剧场'], { requiredTopics: ['医学科普'] });
  assert.deepEqual(chosen, ['医学科普']);
  assert.equal(tailText.nodeValue, '科普仅供参考，不替代线下面诊。');
});

test('skipped topic cleanup falls back to DOM deletion when Backspace is ignored', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const paragraph = (textContent) => ({
    textContent,
    isConnected: true,
    querySelector: () => null,
  });
  const paragraphs = [paragraph('Frozen body')];
  const editor = {
    offsetParent: {},
    focus: () => {},
    dispatchEvent: () => true,
    querySelectorAll: () => paragraphs,
    get lastElementChild() { return paragraphs.at(-1); },
  };
  const page = {
    wait: async ({ time }) => { now += time * 1000; },
    pressKey: async (key) => {
      if (key === 'Enter') paragraphs.push(paragraph(''));
      // Intentionally ignore Backspace to simulate unfocused Chrome window.
    },
    insertText: async (text) => { paragraphs.at(-1).textContent = '#' + text; },
    evaluate: async (source) => {
      if (source.includes("document.querySelectorAll('button')")) return true;
      if (source.includes('creator-editor-topic-container')) return { ok: false, items: [] };
      if (source.includes('range.selectNodeContents')) {
        return vm.runInNewContext(source, {
          document: {
            querySelectorAll: () => [editor],
            createRange: () => ({ selectNodeContents: () => {}, collapse: () => {} }),
          },
          window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
        });
      }
      throw new Error('Unexpected browser operation');
    },
  };
  const chosen = await replaceTopics(page, ['纸剧场'], { requiredTopics: [] });
  assert.deepEqual(chosen, []);
  assert.deepEqual(paragraphs.map(p => p.textContent).filter(Boolean), ['Frozen body']);
});

test('skipped topic cleanup strips inline span wrappers, zero-width chars, and consecutive skipped ASCII+CJK topics', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const makeTextNode = (val) => ({
    nodeType: 3,
    nodeValue: val,
    isConnected: true,
    deleteData(start, count) {
      this.nodeValue = this.nodeValue.slice(0, start) + this.nodeValue.slice(start + count);
    },
    get textContent() { return this.nodeValue; },
    set textContent(v) { this.nodeValue = String(v); },
  });
  const makeSpanNode = (text) => {
    const child = makeTextNode(text);
    return {
      nodeType: 1,
      tagName: 'SPAN',
      className: 'topic-query',
      isConnected: true,
      childNodes: [child],
      querySelector: () => null,
      get textContent() { return this.childNodes.map((n) => n.textContent).join(''); },
      set textContent(v) { this.childNodes = [makeTextNode(String(v))]; },
      remove() {
        this.isConnected = false;
        if (this.parentNode) {
          this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
        }
      },
    };
  };
  const makeChipNode = (name) => ({
    nodeType: 1,
    tagName: 'A',
    className: 'tiptap-topic',
    isConnected: true,
    matches: (sel) => sel === 'a.tiptap-topic',
    querySelector: () => null,
    get textContent() { return '#' + name; },
  });
  const makeP = (children = []) => {
    const p = {
      nodeType: 1,
      tagName: 'P',
      childNodes: [...children],
      isConnected: true,
      querySelector: (sel) => (sel === 'a.tiptap-topic' ? (p.childNodes.find((n) => n.className === 'tiptap-topic') || null) : null),
      get textContent() { return p.childNodes.map((n) => n.textContent).join(''); },
      set textContent(v) { p.childNodes = v ? [makeTextNode(String(v))] : []; },
    };
    p.childNodes.forEach((n) => { n.parentNode = p; });
    return p;
  };
  const bodyNode = makeTextNode('仅供医疗卫生专业人士学术交流，不作个体诊疗依据。');
  const paragraphs = [makeP([bodyNode])];
  const editor = {
    offsetParent: {},
    focus: () => {},
    dispatchEvent: () => true,
    querySelectorAll: (sel) => (sel === ':scope > p' ? paragraphs : []),
    get lastElementChild() { return paragraphs.at(-1); },
  };
  let activeTopic = '';
  let enterCount = 0;
  const page = {
    wait: async ({ time }) => { now += time * 1000; },
    pressKey: async (key) => {
      if (key === 'Enter') {
        enterCount += 1;
        paragraphs.push(makeP([]));
      }
      // Simulate Chrome ignoring Backspace so DOM fallback + orphan sweep are both exercised
    },
    insertText: async (text) => {
      activeTopic = text;
      const p = paragraphs.at(-1);
      if (text === '医学科普') {
        const chip = makeChipNode('医学科普');
        chip.parentNode = p;
        p.childNodes.push(chip);
      } else if (text === '肿瘤MDT') {
        const span = makeSpanNode('#' + text + '\u200b');
        span.parentNode = p;
        p.childNodes.push(span);
      } else if (text === 'Dr咩Pro') {
        const tNode = makeTextNode('#' + text + '\u200b\u00a0');
        tNode.parentNode = p;
        p.childNodes.push(tNode);
      } else {
        const tNode = makeTextNode('#' + text);
        tNode.parentNode = p;
        p.childNodes.push(tNode);
      }
    },
    evaluate: async (source) => {
      if (source.includes("document.querySelectorAll('button')")) return true;
      if (source.includes('creator-editor-topic-container')) {
        if (activeTopic === '医学科普') {
          return { ok: true, index: 0, selected: true, chosenName: '医学科普', fallbackUsed: false, items: ['#医学科普'] };
        }
        return { ok: false, items: [] };
      }
      if (source.includes('range.selectNodeContents') || source.includes('stripInvis')) {
        return vm.runInNewContext(source, {
          document: {
            querySelectorAll: () => [editor],
            createRange: () => ({
              selectNodeContents: () => {},
              selectNode: () => {},
              collapse: () => {},
              setStart: () => {},
              setEnd: () => {},
            }),
            execCommand: () => false,
          },
          window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
        });
      }
      throw new Error('Unexpected browser operation: ' + source.slice(0, 120));
    },
  };
  const chosen = await replaceTopics(
    page,
    ['医学科普', '结直肠癌', '新辅助免疫', '肿瘤MDT', 'Dr咩Pro'],
    { requiredTopics: ['医学科普'] },
  );
  assert.deepEqual(chosen, ['医学科普']);
  const nonChipText = paragraphs
    .map((p) => p.childNodes.filter((n) => n.className !== 'tiptap-topic').map((n) => n.textContent).join(''))
    .join('')
    .replace(/[\u200b-\u200d\ufeff\u00a0]/g, '');
  assert.equal(nonChipText, '仅供医疗卫生专业人士学术交流，不作个体诊疗依据。');
  assert.ok(enterCount <= 3, `Expected trailing empty <p> reuse to avoid stacked Enters, got ${enterCount}`);
});

test('failed topic selection restores the frozen body before returning', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-topic-restore-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'image.png');
  await fs.writeFile(image, 'synthetic image');
  let fills = 0, inserts = 0;
  const snapshot = { url: 'https://creator.xiaohongshu.com/publish/publish', title: 'A walk',
    body: 'A quiet morning', topics: [], imageCount: 1, mediaType: 'image', images: [] };
  const responses = [snapshot.url, true, true,
    { pending: false, errors: [], imageCount: 1, videoPresent: false }, 'ready', 'found'];
  const page = {
    goto: async () => {}, wait: async () => {}, pressKey: async () => {},
    insertText: async () => { inserts++; },
    setFileInput: async () => {},
    fillText: async (_selector, text) => {
      fills++;
      return { filled: true, verified: true, actual: text };
    },
    evaluate: async source => {
      if (source.includes('paragraphCount, topic')) return 'empty';
      if (source.includes('range.selectNodeContents')) return 1;
      if (source.includes("document.querySelectorAll('button')")) return true;
      if (source.includes('creator-editor-topic-container')) {
        if (inserts > 0) throw new Error('topic failure');
        return { ok: false, items: [] };
      }
      if (!responses.length) return { ok: false, items: [] };
      return responses.shift();
    },
  };
  await assert.rejects(publishNote(page, { title: snapshot.title, content: snapshot.body,
    images: image, topics: '痛经' }), /topic failure/);
  assert.equal(fills, 3);
});

test('account identity uses creator response stable ID, never nickname', async () => {
  const identity = await evaluate(creatorIdentityScript(), { fetch: async () => ({ ok: true, json: async () => ({ data: { name: 'Example Creator', user_id: '0123456789abcdef01234567' } }) }) });
  assert.equal(identity.userId, '0123456789abcdef01234567');
  assert.equal(identity.identitySource, 'creator-personal-info');
  await assert.rejects(readCreatorIdentity({ goto: async () => {}, evaluate: async () => ({ logged_in: true, username: 'Example Creator', userId: '' }) }), /stable user ID/);
});

test('creator UI ID is accepted only when linked to the fresh server account', async () => {
  const context = {
    fetch: async () => ({ ok: true, json: async () => ({ data: { name: 'Example Creator', red_num: '123456789' } }) }),
    localStorage: { getItem: () => JSON.stringify({ userName: 'Example Creator', redId: '123456789', userId: '0123456789abcdef01234567' }) },
  };
  const identity = await evaluate(creatorIdentityScript(), context);
  assert.equal(identity.userId, '0123456789abcdef01234567');
  assert.equal(identity.identitySource, 'creator-profile-linked-state');
  context.localStorage.getItem = () => JSON.stringify({ userName: 'Example Creator', redId: '987654321', userId: '0123456789abcdef01234567' });
  const stale = await evaluate(creatorIdentityScript(), context);
  assert.equal(stale.userId, '');
  assert.equal(stale.identitySource, 'unresolved');
});

test('surface selection invokes only the exact requested upload tab', async () => {
  let hasInput = false;
  const clicked = [];
  const tab = { offsetParent: {}, innerText: '上传视频', click() { clicked.push('video'); hasInput = true; } };
  const document = { querySelector: () => hasInput ? {} : null, querySelectorAll: () => [tab] };
  const page = { goto: async () => {}, wait: async () => {}, evaluate: source => evaluate(source, { document, location: { href: 'https://creator.xiaohongshu.com/publish/publish' } }) };
  const selector = await selectPublishSurface(page, 'video');
  assert.match(selector, /video/);
  assert.deepEqual(clicked, ['video']);
});

test('media readiness requires actual video source, not an empty element', () => {
  const document = { querySelector: () => ({ src: '', currentSrc: '', duration: NaN, querySelector: () => null }), querySelectorAll: () => [] };
  const state = evaluate(uploadStateScript(), { document });
  assert.equal(state.videoPresent, false);
  assert.equal(state.videoDuration, null);
});

test('inventory accepts a genuinely empty creator account', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const answers = ['https://creator.xiaohongshu.com/new/note-manager', 0, [], true];
  const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
  assert.deepEqual(await command.func(page, { limit: 30 }), []);
});

test('inventory does not mistake a missing page or login for an empty account', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const answers = ['https://creator.xiaohongshu.com/new/note-manager', 0, [], false];
  const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
  await assert.rejects(command.func(page, { limit: 30 }), /No creator note cards loaded/);
});

test('inventory reports partial coverage instead of treating the requested limit as the account total', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const first = { id: 'a'.repeat(24), title: 'First', date: '2026-01-01 00:00', cover: '', status: 'unknown' };
  const second = { id: 'b'.repeat(24), title: 'Second', date: '2026-01-02 00:00', cover: '', status: 'unknown' };
  const answers = ['https://creator.xiaohongshu.com/new/note-manager', 808, [first, second]];
  const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
  const result = await command.func(page, { limit: 2, 'include-meta': true });
  assert.equal(result.total, 808);
  assert.equal(result.returned, 2);
  assert.equal(result.complete, false);
  assert.equal(result.truncated, true);
  assert.equal(result.requestedLimit, 2);
});

test('inventory accepts a limit above the former 600-note ceiling', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const note = { id: 'c'.repeat(24), title: 'Only one', date: '2026-01-01 00:00', cover: '', status: 'unknown' };
  const answers = ['https://creator.xiaohongshu.com/new/note-manager', 1, [note]];
  const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
  const result = await command.func(page, { limit: 1000, 'include-meta': true });
  assert.equal(result.total, 1);
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.notes.length, 1);
});

test('inventory keeps coverage unknown when total is unavailable and cards stop loading', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const note = { id: 'd'.repeat(24), title: 'Loaded page', date: '', cover: '', status: 'unknown' };
  const answers = ['https://creator.xiaohongshu.com/new/note-manager', null, [note], { found: false }];
  const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
  const result = await command.func(page, { limit: 1000, 'include-meta': true });
  assert.equal(result.total, null);
  assert.equal(result.returned, 1);
  assert.equal(result.complete, false);
  assert.equal(result.truncated, true);
});

test('inventory preserves metadata for a confirmed empty account and rejects conflicting total', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  for (const total of [0, null, 808]) {
    const answers = ['https://creator.xiaohongshu.com/new/note-manager', total, [], { found: false }, true];
    if (total === 0) answers.splice(3, 1);
    const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => answers.shift() };
    if (total === 808) {
      await assert.rejects(command.func(page, { limit: 1000, 'include-meta': true }), /No creator note cards loaded/);
    } else {
      assert.deepEqual(await command.func(page, { limit: 1000, 'include-meta': true }), {
        notes: [], total: 0, returned: 0, complete: true, truncated: false, requestedLimit: 1000,
      });
    }
  }
});

test('emptyStateScript detects real empty note-manager text without [class*="empty"] nodes and ignores login/blank pages', () => {
  const liveEmptyDoc = {
    body: { innerText: '创作服务平台\nDr.咩Pro\n发布笔记\n首页\n笔记管理\n全部 0\n已发布\n审核中\n未通过\n没有找到相关笔记' },
    querySelectorAll: () => [],
  };
  assert.equal(evaluate(emptyStateScript(), { document: liveEmptyDoc }), true);

  const loginDoc = {
    body: { innerText: '请先登录\n扫码登录' },
    querySelectorAll: () => [],
  };
  assert.equal(evaluate(emptyStateScript(), { document: loginDoc }), false);

  const blankDoc = {
    body: { innerText: '' },
    querySelectorAll: () => [],
  };
  assert.equal(evaluate(emptyStateScript(), { document: blankDoc }), false);

  const classEmptyDoc = {
    body: { innerText: '加载中' },
    querySelectorAll: () => [{ offsetParent: {}, innerText: '暂无笔记' }],
  };
  assert.equal(evaluate(emptyStateScript(), { document: classEmptyDoc }), true);
});

function videoEditor({ inputCount = 1, uploadError = null, image = false, durationAfterUpload = 65.13 } = {}) {
  const title = { offsetParent: {}, value: 'Example' };
  const body = { offsetParent: {}, querySelectorAll: () => [] };
  const video = { currentSrc: 'https://example.invalid/old.mp4', duration: 65.13 };
  const input = { accept: '.mp4', files: [], setAttribute() {} };
  const context = { location: { href: 'https://creator.xiaohongshu.com/publish/update' }, document: {
    body: { innerText: '' },
    querySelectorAll(selector) {
      if (selector.includes('placeholder')) return [title];
      if (selector.includes('tiptap')) return [body];
      if (selector === 'input[type="file"]') return Array(inputCount).fill(input);
      return [];
    },
    querySelector(selector) {
      if (selector === 'video') return image ? null : video;
      if (selector === '.img-container') return image ? {} : null;
      if (selector.includes('tiptap')) return body;
      if (selector.includes('data-steward-video-replacement')) return input;
      return null;
    },
  } };
  let uploads = 0;
  const page = {
    goto: async url => { context.location.href = url; }, wait: async () => {},
    evaluate: source => evaluate(source, context),
    async setFileInput(files) {
      uploads++;
      if (uploadError) throw new Error(uploadError);
      const stat = await fs.stat(files[0]);
      input.files = [{ name: path.basename(files[0]), size: stat.size }];
      video.currentSrc = 'blob:prepared-video';
      video.duration = durationAfterUpload;
    },
  };
  return { page, uploads: () => uploads, context };
}

test('video replacement selects one native input once and retains preparation evidence', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-video-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  await fs.writeFile(video, 'synthetic video');
  const editor = videoEditor();
  const evidence = await replaceVideo(editor.page, video);
  assert.equal(editor.uploads(), 1);
  assert.equal(evidence.selectedFile.name, 'clip.mp4');
  assert.equal(evidence.before.src, 'https://example.invalid/old.mp4');
  assert.equal(evidence.prepared.src, 'blob:prepared-video');
  const ambiguous = videoEditor({ inputCount: 2 });
  await assert.rejects(replaceVideo(ambiguous.page, video), /unavailable/);
  assert.equal(ambiguous.uploads(), 0);
  const lost = videoEditor({ uploadError: 'Connection lost after upload' });
  await assert.rejects(replaceVideo(lost.page, video), /Connection lost/);
  assert.equal(lost.uploads(), 1);
});

test('video replacement does not wait for a transient null browser duration', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-video-duration-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  await fs.writeFile(video, 'synthetic video');
  const editor = videoEditor({ durationAfterUpload: null });
  const evidence = await replaceVideo(editor.page, video);
  assert.equal(evidence.prepared.src, 'blob:prepared-video');
  assert.equal(evidence.prepared.duration, null);
});

test('video replacement waits for upload progress and disabled publish button to clear after blob preview appears', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-video-gate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  await fs.writeFile(video, 'synthetic video');
  const editor = videoEditor();
  let waits = 0;
  const progressBar = { offsetParent: {}, className: 'video-uploading-progress' };
  const publishBtn = {
    offsetParent: {},
    disabled: false,
    shadowRoot: { querySelector: () => ({ disabled: waits < 2, className: waits < 2 ? 'd-button is-disabled' : 'd-button' }) },
  };
  const baseQsa = editor.context.document.querySelectorAll.bind(editor.context.document);
  editor.context.document.querySelectorAll = selector => {
    if (selector.includes('uploading')) return waits < 1 ? [progressBar] : [];
    if (selector === 'xhs-publish-btn') return [publishBtn];
    return baseQsa(selector);
  };
  editor.page.wait = async () => { waits += 1; };
  const evidence = await replaceVideo(editor.page, video);
  assert.equal(waits, 2);
  assert.equal(evidence.prepared.src, 'blob:prepared-video');
});

test('video readback uses the real cover preview instead of a decorative data image', async () => {
  const title = { offsetParent: {}, value: 'Example' };
  const topic = { getAttribute: () => JSON.stringify({ id: 'topic-1', name: '城市漫步' }), textContent: '#城市漫步' };
  const paragraph = { cloneNode() {
    return { innerText: 'Caption', textContent: 'Caption', querySelectorAll: () => [] };
  } };
  const body = { offsetParent: {}, querySelectorAll(selector) {
    if (selector === ':scope > p') return [paragraph];
    if (selector === 'a.tiptap-topic') return [topic];
    return [];
  } };
  const video = { currentSrc: 'https://example.invalid/video.mp4', duration: NaN };
  const cover = { style: { backgroundImage: 'url("https://example.invalid/cover.jpg")' } };
  const document = {
    querySelectorAll(selector) {
      if (selector.includes('placeholder')) return [title];
      if (selector.includes('tiptap')) return [body];
      if (selector === 'video') return [video];
      if (selector === '.img-container') return [];
      return [];
    },
    querySelector(selector) {
      if (selector === 'video') return video;
      if (selector.includes('cover-plugin-preview')) return cover;
      return null;
    },
  };
  const row = await readEditor({ evaluate: async source => evaluate(source, { document, location: { href: 'https://creator.xiaohongshu.com/publish/update' } }) });
  assert.equal(row.cover.url, 'https://example.invalid/cover.jpg');
  assert.equal(row.video.duration, null);
});

test('note readback allows a slow creator editor to finish loading', async () => {
  const noteId = '000000000000000000000001';
  let waits = 0;
  const title = { offsetParent: {} };
  const document = { querySelectorAll: selector => selector.includes('placeholder') ? (waits >= 1 ? [title] : []) : [] };
  const originalNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  const page = {
    goto: async () => {},
    wait: async options => {
      assert.equal(options.time, 0.5);
      waits++;
      clock += 30_000;
    },
    evaluate: source => evaluate(source, { document, location: { href: `https://creator.xiaohongshu.com/publish/update?id=${noteId}&noteType=video` } }),
  };
  try {
    await openEditor(page, noteId, 'video');
    assert.equal(waits, 1);
  } finally {
    Date.now = originalNow;
  }
});

test('edit confirmation allows a slow creator success page', async () => {
  const originalNow = Date.now;
  let clock = 0;
  let polls = 0;
  Date.now = () => clock;
  const page = {
    wait: async options => {
      assert.equal(options.time, 0.5);
      clock += 30_000;
    },
    evaluate: async source => {
      if (String(source).includes('xhs-publish-btn')) {
        return { ok: true, via: 'component-method', name: '_onPublish' };
      }
      polls++;
      return polls >= 2
        ? 'https://creator.xiaohongshu.com/publish/editSuccess'
        : 'https://creator.xiaohongshu.com/publish/update?id=000000000000000000000001';
    },
  };
  try {
    assert.equal(await submitEdit(page), '_onPublish');
    assert.equal(polls, 2);
  } finally {
    Date.now = originalNow;
  }
});

test('video edit rejects an image target before changing its fields or media', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-target-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4'), cover = path.join(dir, 'cover.png');
  await fs.writeFile(video, 'synthetic video');
  await fs.writeFile(cover, 'synthetic image');
  const editor = videoEditor({ image: true });
  const command = getRegistry().get('xiaohongshu/edit-note');
  await assert.rejects(command.func(editor.page, { 'note-id': '000000000000000000000001',
    title: 'Example', content: 'Caption', video }), /existing video note/);
  assert.equal(editor.uploads(), 0);
  assert.match(editor.context.location.href, /noteType=video/);
  const coverOnlyEditor = videoEditor({ image: true });
  await assert.rejects(command.func(coverOnlyEditor.page, { 'note-id': '000000000000000000000001',
    title: 'Example', content: 'Caption', cover }), /existing video note/);
  assert.equal(coverOnlyEditor.uploads(), 0);
  assert.match(coverOnlyEditor.context.location.href, /noteType=video/);
});

test('renewed CDN signatures and blob previews do not prove a changed saved video', () => {
  const original = 'https://example.invalid/video.mp4?signature=old';
  assert.equal(videoSourceChanged(original, 'https://example.invalid/video.mp4?signature=new'), false);
  assert.equal(videoSourceChanged(original, 'https://other-cdn.invalid/video.mp4'), false);
  assert.equal(videoSourceChanged(original, 'blob:prepared-video'), false);
  assert.equal(videoSourceChanged(original, 'https://example.invalid/revised.mp4'), true);
});

// Exercise the registered adapter against an actual DOM-shaped editor. Each
// goto reloads persisted state, so preview changes cannot masquerade as saves.
function stagedVideoEditor({ savedVideo = 'changed', savedCover = 'changed', throwAtSubmit = 0,
  initialTopics = [], savedTopicsAfterVideo } = {}) {
  const observed = { opens: [], submissions: 0, videoUploads: 0, coverUploads: 0,
    coverConfirmations: 0, bodyFills: [], topicSearches: [] };
  const topicNode = name => ({ id: `topic-${name}`, name });
  const attrs = properties => Object.defineProperties({ offsetParent: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
    getAttribute(name) { return this.attributes[name] ?? null; },
  }, Object.getOwnPropertyDescriptors(properties));
  let persisted = { title: 'Original', body: 'Original caption', topics: initialTopics.map(topicNode),
    video: 'https://example.invalid/original.mp4', cover: 'https://example.invalid/original-cover.jpg' };
  let composer = { ...persisted }, dialogOpen = false, thumbnails = [];
  const location = { href: '' };
  const title = attrs({ get value() { return composer.title; } });
  const paragraph = { cloneNode: () => ({ innerText: composer.body, querySelectorAll: () => [] }) };
  const body = attrs({
    focus() {},
    querySelectorAll(selector) {
      if (selector === ':scope > p') return [paragraph];
      if (selector === 'a.tiptap-topic') {
        return composer.topics.map(topic => ({ getAttribute: () => JSON.stringify(topic) }));
      }
      return [];
    },
  });
  let topicQuery = '';
  const topicButton = { innerText: '话题', click() { topicQuery = ''; } };
  const topicPicker = { querySelectorAll: () => [{
    querySelector: () => ({ textContent: `#${topicQuery}` }),
    click() { composer.topics = [...composer.topics, topicNode(topicQuery)]; },
  }] };
  const video = { get currentSrc() { return composer.video; }, duration: null, querySelector: () => null };
  const preview = attrs({ get style() { return { backgroundImage: `url("${composer.cover}")` }; } });
  const videoInput = attrs({ accept: 'video/mp4', files: [] });
  const coverInput = attrs({ accept: 'image/png', files: [], closest: () => dialog });
  const complete = attrs({ innerText: '完成', disabled: false, click() {
    observed.coverConfirmations++; dialogOpen = false;
    composer.cover = 'https://example.invalid/selected-cover.jpg?preview=1';
  } });
  const entryText = attrs({
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    dispatchEvent: () => {
      dialogOpen = true;
      thumbnails = [{ src: composer.cover, complete: true, naturalWidth: 100 }];
    },
  });
  const coverEntry = attrs({
    querySelector: selector => selector === '.cover-edit-entry-text' ? entryText : null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    dispatchEvent: () => {
      dialogOpen = true;
      thumbnails = [{ src: composer.cover, complete: true, naturalWidth: 100 }];
    },
  });
  const dialog = attrs({ get offsetParent() { return dialogOpen ? {} : null; },
    contains: el => el === coverInput,
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return [coverInput];
      if (selector === 'img') return thumbnails;
      if (selector === 'button, [role="button"]') return [complete];
      if (selector === '[class*="loading"], [class*="uploading"]') return [];
      throw new Error(`Unexpected dialog selector ${selector}`);
    },
  });
  const host = attrs({ getBoundingClientRect: () => ({ width: 100, height: 30 }), _onPublish() {
    observed.submissions++;
    if (throwAtSubmit === observed.submissions) throw new Error('Connection lost after submit invocation');
    if (observed.submissions === 1) {
      persisted = { ...composer,
        topics: savedTopicsAfterVideo?.map(topicNode) ?? composer.topics,
        video: observed.videoUploads === 0 ? persisted.video
          : savedVideo === 'empty' ? '' : savedVideo === 'unchanged'
            ? persisted.video : 'https://example.invalid/revised.mp4',
        cover: observed.videoUploads === 0 ? composer.cover : 'https://example.invalid/video-default-cover.jpg' };
    } else {
      persisted = { ...composer, cover: savedCover === 'unchanged'
        ? persisted.cover : savedCover === 'different' ? 'https://example.invalid/other-cover.jpg'
          : 'https://cdn.example.invalid/platform-transformed-cover.jpg?saved=1' };
    }
    location.href = 'https://creator.xiaohongshu.com/publish/editSuccess';
  } });
  const all = [title, body, preview, videoInput, coverInput, complete, dialog, host, coverEntry];
  const document = {
    body: { innerText: '' },
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    querySelectorAll(selector) {
      if (selector === 'button') return [topicButton];
      if (selector.includes('placeholder')) return [title];
      if (selector.includes('tiptap')) return [body];
      if (selector === 'input[type="file"]') return [videoInput];
      if (selector === '.img-container' || selector === '.cover-plugin-preview img') return [];
      if (selector.startsWith('[data-steward-cover-preview]')) return all;
      if (selector === '.cover-plugin-preview .default, [class*="cover-preview"]') return [preview];
      if (selector === '.cover-plugin-preview .cover-edit-entry') return [coverEntry];
      if (selector.startsWith('[role="dialog"]')) return [dialog];
      if (selector === 'xhs-publish-btn') return [host];
      throw new Error(`Unexpected document list selector ${selector}`);
    },
    querySelector(selector) {
      if (selector === '#creator-editor-topic-container') return topicPicker;
      if (selector === 'video') return video;
      if (selector === '.img-container') return null;
      if (selector.includes('tiptap')) return body;
      if (selector.includes('data-steward-video-replacement')) return videoInput;
      if (selector.startsWith('.cover-plugin-preview .default[style')) return preview;
      if (selector === 'input[data-rednote-cover-input="true"]') return coverInput.attributes['data-rednote-cover-input'] ? coverInput : null;
      if (selector === '[data-rednote-cover-dialog="true"]') return dialog.attributes['data-rednote-cover-dialog'] ? dialog : null;
      if (selector === '.cover-plugin-preview .cover-edit-entry') return coverEntry;
      throw new Error(`Unexpected document selector ${selector}`);
    },
  };
  const page = {
    goto: async url => { observed.opens.push(url); location.href = url; composer = { ...persisted }; },
    evaluate: async source => evaluate(source, {
      document,
      location,
      window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) },
      MouseEvent: class {
        constructor(type, options) { this.type = type; this.options = options; }
      },
    }),
    fillText: async (selector, value) => {
      if (selector.includes('placeholder')) composer.title = value;
      else {
        observed.bodyFills.push(value);
        composer.body = value;
        composer.topics = [];
      }
      return { filled: true, verified: true, actual: value };
    },
    pressKey: async key => { assert.equal(key, 'Enter'); },
    insertText: async text => { topicQuery = text; observed.topicSearches.push(text); },
    hover: async () => {},
    setFileInput: async (files, selector) => {
      const stat = await fs.stat(files[0]);
      const file = { name: path.basename(files[0]), size: stat.size };
      if (selector.includes('video-replacement')) {
        observed.videoUploads++; videoInput.files = [file]; composer.video = 'blob:replacement-video';
      } else {
        observed.coverUploads++; coverInput.files = [file];
        thumbnails = [{ src: 'blob:selected-cover', complete: true, naturalWidth: 100 }];
      }
    },
    wait: async options => {
      if ([1, 0.3, 0.8, 0.6].includes(options?.time)) return;
      throw new Error('Unexpected pending editor state');
    },
  };
  return { page, observed };
}

async function stagedEditFixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-staged-edit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4'), cover = path.join(dir, 'cover.png');
  await fs.writeFile(video, 'synthetic video'); await fs.writeFile(cover, 'synthetic image');
  const fixture = stagedVideoEditor(options);
  return {
    ...fixture,
    run: extra => getRegistry().get('xiaohongshu/edit-note').func(fixture.page,
      { 'note-id': '000000000000000000000001', title: 'Revised', content: 'Revised caption', video, cover, ...extra }),
    runCopyOnly: extra => getRegistry().get('xiaohongshu/edit-note').func(fixture.page,
      { 'note-id': '000000000000000000000001', title: 'Original', content: 'Original caption',
        'prepare-only': true, ...extra }),
    runCoverOnly: extra => getRegistry().get('xiaohongshu/edit-note').func(fixture.page,
      { 'note-id': '000000000000000000000001', title: 'Revised', content: 'Revised caption', cover, ...extra }),
  };
}

test('video and cover save in two stages and verify the same reopened note', async t => {
  const f = await stagedEditFixture(t);
  const [result] = await f.run();
  assert.equal(result.status, 'updated');
  assert.equal(result.video.duration, null);
  assert.equal(result.cover.preCoverSource, 'https://example.invalid/video-default-cover.jpg');
  assert.equal(result.cover.identityVerifiedAfterSave, false);
  assert.equal(result.cover.savedSourceChanged, true);
  assert.equal(result.cover.bytesCompared, false);
  assert.equal(f.observed.submissions, 2);
  assert.equal(f.observed.videoUploads, 1); assert.equal(f.observed.coverUploads, 1);
  assert.equal(f.observed.coverConfirmations, 1); assert.equal(f.observed.opens.length, 3);
  assert.ok(f.observed.opens.every(url => url.includes('id=000000000000000000000001')));
});

test('changing topics rebuilds the body before native topic replacement', async t => {
  const f = await stagedEditFixture(t, { initialTopics: ['Prior', 'Shared'] });
  const [result] = await f.runCopyOnly({ topics: 'Shared,New' });
  assert.equal(result.status, 'prepared');
  assert.equal(result.body, 'Original caption');
  assert.deepEqual(Array.from(result.topics, ({ id, name }) => [id, name]),
    [['topic-Shared', 'Shared'], ['topic-New', 'New']]);
  assert.deepEqual(f.observed.bodyFills, ['Original caption']);
  assert.equal(f.observed.submissions, 0);
});

test('clearing all topics removes native nodes without invoking the picker', async t => {
  const f = await stagedEditFixture(t, { initialTopics: ['Prior'] });
  const [result] = await f.runCopyOnly({ topics: '' });
  assert.equal(result.body, 'Original caption');
  assert.equal(result.topics.length, 0);
  assert.deepEqual(f.observed.topicSearches, []);
  assert.equal(f.observed.submissions, 0);
});

test('changing only the body reattaches the requested native topics', async t => {
  const f = await stagedEditFixture(t, { initialTopics: ['Shared'] });
  const [result] = await f.runCopyOnly({ content: 'Revised caption', topics: 'Shared' });
  assert.equal(result.body, 'Revised caption');
  assert.equal(result.topics[0]?.id, 'topic-Shared');
  assert.deepEqual(f.observed.topicSearches, ['Shared']);
  assert.equal(f.observed.submissions, 0);
});

test('cover stage rebuilds the saved body when it reopens with different native topics', async t => {
  const f = await stagedEditFixture(t, { initialTopics: ['Prior'], savedTopicsAfterVideo: ['Prior'] });
  const [result] = await f.run({ title: 'Original', content: 'Original caption', topics: 'New' });
  assert.equal(result.status, 'updated');
  assert.equal(result.topicNodes[0]?.id, 'topic-New');
  assert.deepEqual(f.observed.bodyFills, ['Original caption', 'Original caption']);
  assert.deepEqual(f.observed.topicSearches, ['New', 'New']);
  assert.equal(f.observed.submissions, 2);
});

test('custom cover timeout is configurable and invalid values fail before browser use', async t => {
  const command = getRegistry().get('xiaohongshu/edit-note');
  const option = command.args.find(arg => arg.name === 'cover-timeout');
  assert.equal(option.default, 120);
  const f = await stagedEditFixture(t);
  await assert.rejects(f.run({ 'cover-timeout': 5 }), /cover-timeout must be between 10 and 900 seconds/);
  assert.equal(f.observed.opens.length, 0);
  assert.equal(f.observed.videoUploads, 0);
  assert.equal(f.observed.coverUploads, 0);
});

test('a custom cover can be repaired without uploading the saved video again', async t => {
  const f = await stagedEditFixture(t);
  const events = [];
  const previousProgress = process.env.XHS_OPS_PROGRESS;
  process.env.XHS_OPS_PROGRESS = '1';
  t.after(() => {
    if (previousProgress === undefined) delete process.env.XHS_OPS_PROGRESS;
    else process.env.XHS_OPS_PROGRESS = previousProgress;
  });
  t.mock.method(process.stderr, 'write', line => {
    if (String(line).startsWith(PROGRESS_PREFIX)) events.push(JSON.parse(String(line).slice(PROGRESS_PREFIX.length)));
    return true;
  });
  const [result] = await f.runCoverOnly();
  assert.equal(result.status, 'updated');
  assert.equal(result.replacement, null);
  assert.equal(result.video.src, 'https://example.invalid/original.mp4');
  assert.equal(result.cover.identityVerifiedAfterSave, true);
  assert.equal(f.observed.submissions, 1);
  assert.equal(f.observed.videoUploads, 0);
  assert.equal(f.observed.coverUploads, 1);
  assert.equal(f.observed.coverConfirmations, 1);
  assert.equal(f.observed.opens.length, 2);
  for (const phase of ['prepared', 'submit_attempted']) {
    const event = events.find(value => value.phase === phase);
    assert.equal(event.detail.stage, 'cover-and-copy');
    assert.equal(event.detail.cover.preCoverSource, 'https://example.invalid/original-cover.jpg');
    assert.equal(event.detail.cover.source, result.cover.source);
    assert.equal(event.detail.cover.confirmationClicked, true);
  }
});

test('cover-only edit rejects mixed image replacement before opening the editor', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-cover-mixed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'image.png');
  await fs.writeFile(image, 'synthetic image');
  const page = { goto: async () => { throw new Error('Unexpected browser navigation'); } };
  await assert.rejects(getRegistry().get('xiaohongshu/edit-note').func(page,
    { 'note-id': '000000000000000000000001', title: 'Revised', content: 'Caption', cover: image, images: image }),
  /custom video cover cannot replace images/);
});

for (const savedVideo of ['unchanged', 'empty']) {
  test(`the cover stage never starts when the first saved video is ${savedVideo}`, async t => {
    const f = await stagedEditFixture(t, { savedVideo });
    await assert.rejects(f.run(), /saved video source did not change/);
    assert.equal(f.observed.submissions, 1); assert.equal(f.observed.videoUploads, 1);
    assert.equal(f.observed.coverUploads, 0); assert.equal(f.observed.coverConfirmations, 0);
  });
}

test('a changed cover preview cannot verify a saved cover that is unchanged', async t => {
  const f = await stagedEditFixture(t, { savedCover: 'unchanged' });
  await assert.rejects(f.run(), /readback did not match/);
  assert.equal(f.observed.submissions, 2); assert.equal(f.observed.videoUploads, 1);
  assert.equal(f.observed.coverUploads, 1); assert.equal(f.observed.opens.length, 3);
});

test('a platform-transformed saved cover is accepted when its resource identity changes', async t => {
  const f = await stagedEditFixture(t, { savedCover: 'different' });
  const [result] = await f.run();
  assert.equal(result.status, 'updated');
  assert.equal(result.cover.preCoverSource, 'https://example.invalid/video-default-cover.jpg');
  assert.equal(result.cover.savedSource, '/other-cover.jpg');
  assert.equal(result.cover.savedSourceChanged, true);
  assert.equal(result.cover.bytesCompared, false);
});

test('prepare-only leaves the cover stage pending and never submits either stage', async t => {
  const f = await stagedEditFixture(t);
  const [result] = await f.run({ 'prepare-only': true });
  assert.equal(result.status, 'prepared'); assert.equal(result.submitted, false);
  assert.equal(result.cover, null);
  assert.equal(result.recovery.coverStage, 'pending-after-video-save');
  assert.deepEqual(result.recovery.pendingStages, ['cover-and-copy']);
  assert.equal(f.observed.submissions, 0); assert.equal(f.observed.videoUploads, 1);
  assert.equal(f.observed.coverUploads, 0); assert.equal(f.observed.opens.length, 1);
});

for (const throwAtSubmit of [1, 2]) {
  test(`an unknown stage ${throwAtSubmit} submission never triggers another submit or video upload`, async t => {
    const f = await stagedEditFixture(t, { throwAtSubmit });
    await assert.rejects(f.run(), /Submit handler threw after invocation/);
    assert.equal(f.observed.submissions, throwAtSubmit); assert.equal(f.observed.videoUploads, 1);
    assert.equal(f.observed.coverUploads, throwAtSubmit - 1);
  });
}
test('image path parsing accepts JSON arrays and preserves comma-delimited compatibility', () => {
  assert.deepEqual(parseImagePaths(JSON.stringify(['/tmp/one,two.jpg', '/tmp/three.jpg'])), ['/tmp/one,two.jpg', '/tmp/three.jpg']);
  assert.deepEqual(parseImagePaths('/tmp/one.jpg,/tmp/two.jpg'), ['/tmp/one.jpg', '/tmp/two.jpg']);
});

function createPublishCoverPage({ revertAfterReapply = false, quotaToast = '' } = {}) {
  const events = [];
  let previewUrl = 'https://example.invalid/default-frame.jpg';
  let dialogOpen = false;
  let coverConfirmCount = 0;

  const page = {
    goto: async () => {},
    wait: async () => {},
    hover: async () => { events.push('coverHover'); },
    click: async selector => {
      events.push(`coverClick:${selector}`);
      if (selector === '[data-steward-cover-confirm="true"]') {
        coverConfirmCount++;
        dialogOpen = false;
        previewUrl = `https://example.invalid/custom-cover-${coverConfirmCount}.jpg`;
      }
    },
    setFileInput: async (_files, selector) => {
      if (selector.includes('video')) events.push('videoUpload');
      else events.push('coverUpload');
    },
    fillText: async (selector, text) => {
      events.push(selector.includes('标题') ? 'fillTitle' : 'fillBody');
      return { filled: true, verified: true, actual: text };
    },
    evaluate: async source => {
      if (source === 'location.href') return 'https://creator.xiaohongshu.com/publish/publish';
      if (source.startsWith('Boolean(document.querySelector(')) return true;
      if (source.includes('composerReady')) return { pending: false, errors: [], videoPresent: true, composerReady: true, imageCount: 0 };
      if (source.includes("return title ? 'ready' : ''")) return 'ready';
      if (source.includes("return editor ? 'found' : ''")) return 'found';
      if (source.includes('mediaType') && source.includes('tiptap-topic')) {
        if (revertAfterReapply && coverConfirmCount >= 2) {
          previewUrl = 'https://example.invalid/default-frame.jpg';
        }
        return {
          url: 'https://creator.xiaohongshu.com/publish/publish',
          title: 'Video title',
          body: 'Video body',
          topics: [],
          imageCount: 0,
          videoPresent: true,
          mediaType: 'video',
          cover: { url: previewUrl },
        };
      }
      if (source.includes('const preview = document.querySelector')) {
        return previewUrl;
      }
      if (source.includes('[data-steward-cover-preview]')) return '[data-steward-cover-preview="true"]';
      if (source.includes('const entries = Array.from')) return { count: 1, visible: [true] };
      if (source.includes('cover-edit-entry-text')) { dialogOpen = true; return { clicked: true, target: 'cover-edit-entry' }; }
      if (source.includes('mojito-canvas-uploaded')) {
        return {
          filename: 'cover.png',
          hasThumbnail: true,
          editorMode: 'mojito',
          thumbnailSource: 'blob:thumb',
          fileSelectionEvidence: 'file-input',
          thumbnailSelected: true,
          confirmationClicked: true,
        };
      }
      if (source.includes('findVisibleCoverDialogs') && !source.includes('上传封面') && !source.includes('setAttribute')) return dialogOpen;
      if (source.includes('上传封面')) return { ready: true, switched: false };
      if (source.includes("setAttribute('data-rednote-cover-input'")) return 'input[data-rednote-cover-input="true"]';
      if (source.includes('Array.from(dialog?.querySelectorAll')) return [];
      if (source.includes('isVis(dialog)')) return dialogOpen;
      if (source.includes('activeElement.blur()')) {
        events.push('blur');
        if (revertAfterReapply) previewUrl = 'https://example.invalid/default-frame.jpg';
        return;
      }
      if (source.includes('_onPublish')) {
        events.push('submit');
        return { invoked: true, via: 'button' };
      }
      if (source.includes('publishSuccess')) {
        return quotaToast
          ? { ok: false, href: 'https://creator.xiaohongshu.com/publish/publish', quotaToast, verifyToast: '' }
          : { ok: true };
      }
      return null;
    },
  };
  return { page, events };
}

test('publishNote fills copy before applying custom cover and surfaces -14000 quota immediately', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-pub-order-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  const cover = path.join(dir, 'cover.png');
  await fs.writeFile(video, 'synthetic video');
  await fs.writeFile(cover, 'synthetic image');

  const okFixture = createPublishCoverPage();
  const [res] = await publishNote(okFixture.page, { title: 'Video title', content: 'Video body', video, cover, topics: '' });
  assert.equal(res.status, 'submitted');
  assert.ok(okFixture.events.indexOf('fillBody') < okFixture.events.indexOf('coverUpload'));
  assert.ok(okFixture.events.indexOf('coverClick:[data-steward-cover-confirm="true"]') < okFixture.events.indexOf('blur'));
  assert.ok(okFixture.events.indexOf('blur') < okFixture.events.indexOf('submit'));

  const quotaFixture = createPublishCoverPage({ quotaToast: '今日发布数达到上限 (-14000)' });
  await assert.rejects(
    publishNote(quotaFixture.page, { title: 'Video title', content: 'Video body', video, cover, topics: '' }),
    error => error.code === 'daily_quota_exceeded',
  );
});

test('publishNote aborts before submit when custom cover reverts after settle', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-pub-drift-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  const cover = path.join(dir, 'cover.png');
  await fs.writeFile(video, 'synthetic video');
  await fs.writeFile(cover, 'synthetic image');

  const driftFixture = createPublishCoverPage({ revertAfterReapply: true });
  await assert.rejects(
    publishNote(driftFixture.page, { title: 'Video title', content: 'Video body', video, cover, topics: '' }),
    /reverted before publish submission/,
  );
  assert.equal(driftFixture.events.includes('submit'), false);
});

test('openEditor falls back to page.goto when router.push leaves location on /publish/publish', async () => {
  const noteId = '000000000000000000000002';
  let href = 'https://creator.xiaohongshu.com/publish/publish?source=official';
  const gotos = [];
  const title = { offsetParent: {} };
  const document = {
    querySelector: () => ({ __vue_app__: { config: { globalProperties: { $router: { push: async () => {}, replace: async () => {} } } } } }),
    querySelectorAll: selector => selector.includes('placeholder') ? [title] : [],
    body: { firstElementChild: null, innerText: '' },
  };
  const page = {
    cdp: async () => ({}),
    wait: async () => {},
    goto: async url => {
      gotos.push(url);
      href = url;
    },
    evaluate: async source => {
      const result = vm.runInNewContext(`(${source})`, { document, location: { href }, URL, URLSearchParams, String });
      return typeof result === 'function' ? await result() : result;
    },
  };
  await openEditor(page, noteId, 'normal');
  assert.deepEqual(gotos, [`https://creator.xiaohongshu.com/publish/update?id=${noteId}&noteType=normal`]);
});

test('openEditor and waitForEditor fast-fail immediately on 300013 redirect or security text', async () => {
  const noteId = '000000000000000000000003';
  let waits = 0;
  const redirectPage = {
    goto: async () => {},
    wait: async () => { waits++; },
    evaluate: async source => evaluate(source, {
      document: { querySelectorAll: () => [], body: { innerText: '' } },
      location: { href: 'https://www.xiaohongshu.com/website-login/error?httpStatus=461&error_code=300013&error_msg=%E6%A3%80%E6%B5%8B%E5%88%B0%E5%BC%82%E5%B8%B8%E8%AE%BF%E9%97%AE' },
      URL,
    }),
  };
  await assert.rejects(openEditor(redirectPage, noteId, 'normal'), error => error.code === 'SECURITY_RATE_LIMIT_300013');
  assert.equal(waits, 0);

  const textPage = {
    goto: async () => {},
    wait: async () => { waits++; },
    evaluate: async source => evaluate(source, {
      document: { querySelectorAll: () => [], body: { innerText: '由于安全限制，检测到异常访问，请稍后再试' } },
      location: { href: `https://creator.xiaohongshu.com/publish/update?id=${noteId}&noteType=normal` },
      URL,
    }),
  };
  await assert.rejects(openEditor(textPage, noteId, 'normal'), error => error.code === 'SECURITY_RATE_LIMIT_300013');
  assert.equal(waits, 0);
});

test('submitEdit immediately classifies -14000 quota, 300013 security rate-limit, 100024 edit cap, verification, and deleted-manuscript / 原内容已删除 toasts', async () => {
  for (const [toastText, expectedCode] of [
    ['今日发布数达到上限 (-14000)', 'daily_quota_exceeded'],
    ['检测到异常访问 (error_code=300013)', 'SECURITY_RATE_LIMIT_300013'],
    ['修改次数已达上限，不可继续修改 (code=100024)', 'note_edit_cap_100024'],
    ['请先完成安全验证', 'verification_required'],
    ['此笔记原稿不存在，必须重新发布', 'deleted_manuscript_requires_republish'],
    ['原内容已删除', 'deleted_manuscript_requires_republish'],
    ['该笔记已删除', 'deleted_manuscript_requires_republish'],
  ]) {
    let call = 0;
    let waits = 0;
    const host = { offsetParent: {}, getBoundingClientRect: () => ({ width: 100, height: 30 }), _onPublish() {} };
    const toast = {
      innerText: toastText,
      style: { display: 'block', visibility: 'visible', opacity: '1' },
      getBoundingClientRect: () => ({ width: 120, height: 32 }),
    };
    const page = {
      wait: async () => { waits++; },
      evaluate: async source => {
        call++;
        if (call === 1) {
          return evaluate(source, { document: { querySelectorAll: () => [host] } });
        }
        return evaluate(source, {
          location: { href: 'https://creator.xiaohongshu.com/publish/update?id=000000000000000000000001' },
          document: { querySelectorAll: () => [toast], body: { innerText: '' } },
          getComputedStyle: el => el.style,
        });
      },
    };
    await assert.rejects(submitEdit(page), error => error.code === expectedCode);
    assert.equal(waits, 0);
  }
});

test('inventory waits through delayed shell render before returning loaded notes', async () => {
  const command = getRegistry().get('xiaohongshu/inventory');
  const delayedNote = { id: 'c'.repeat(24), title: 'Delayed Note', date: '2026-12-08 10:00', cover: '', status: 'unknown' };
  const answers = [
    'https://creator.xiaohongshu.com/new/note-manager',
    null, [], { found: false }, false,
    'https://creator.xiaohongshu.com/new/note-manager',
    1, [delayedNote],
  ];
  const waitTimes = [];
  const page = {
    goto: async () => {},
    wait: async opts => { waitTimes.push(opts?.time); },
    evaluate: async () => answers.shift(),
  };
  const result = await command.func(page, { limit: 30 });
  assert.deepEqual(waitTimes, [2, 0.5]);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, delayedNote.id);
});

test('replaceImages pre-trims excess originals so 13..18-image carousels never exceed the 18-image ceiling', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-replace-imgs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const newFiles = [];
  for (let i = 1; i <= 6; i += 1) {
    const fp = path.join(dir, `0${i}.png`);
    await fs.writeFile(fp, `slide-${i}`);
    newFiles.push(fp);
  }

  const runScenario = async (initialCount, replacementFiles, { inputInitiallyMounted = true } = {}) => {
    const items = Array.from({ length: initialCount }, (_, i) => `old-${i + 1}`);
    let maxObserved = items.length;
    let minBeforeFirstNew = items.length;
    let uploadedAny = false;
    let inputMounted = inputInitiallyMounted;
    let entryClicks = 0;
    let fileDialogSuppressedDuringEntryClick = false;
    let dialogGuardActive = false;
    const win = {};
    const page = {
      wait: async () => {},
      hover: async () => {},
      click: async (selector) => {
        if (selector === '.img-container .close-btn') {
          items.shift();
          if (!uploadedAny) minBeforeFirstNew = Math.min(minBeforeFirstNew, items.length);
        } else if (selector === '.img-upload-area .entry') {
          entryClicks += 1;
          fileDialogSuppressedDuringEntryClick = dialogGuardActive;
          inputMounted = true;
        }
      },
      evaluate: async (source) => {
        if (source === "document.querySelectorAll('.img-container').length") return items.length;
        if (source.startsWith('(sel => Boolean(document.querySelector(sel)))(')) return inputMounted;
        if (source.includes('__stewardOrigInputClick = HTMLInputElement.prototype.click')) {
          dialogGuardActive = true;
          return true;
        }
        if (source.includes('delete window.__stewardOrigInputClick')) {
          dialogGuardActive = false;
          return true;
        }
        if (source === 'window.__stewardUploadFiles = []; window.__stewardUploadParts = []; true') {
          win.parts = [];
          win.files = [];
          return true;
        }
        if (source === 'window.__stewardUploadParts = []; true') {
          win.parts = [];
          return true;
        }
        if (source.includes('window.__stewardUploadParts.push')) {
          const m = source.match(/\("([^"]+)"\)$/);
          const buf = Buffer.from(m[1], 'base64');
          win.parts.push(buf);
          return buf.length;
        }
        if (source.includes('window.__stewardUploadFiles.push')) {
          const size = win.parts.reduce((acc, b) => acc + b.length, 0);
          win.files.push(size);
          win.parts = [];
          return { ok: true, size };
        }
        if (source.includes('new DataTransfer()')) {
          const cnt = win.files.length;
          win.files = [];
          if (items.length >= 18) {
            return { ok: false, error: 'Xiaohongshu 18-image ceiling exceeded' };
          }
          uploadedAny = true;
          items.push(`new-${items.length + 1}`);
          maxObserved = Math.max(maxObserved, items.length);
          return { ok: true, count: cnt };
        }
        if (source.includes('delete window.__stewardUploadFiles')) return true;
        throw new Error(`Unexpected evaluate: ${source}`);
      },
    };
    await replaceImages(page, replacementFiles);
    return { items, maxObserved, minBeforeFirstNew, entryClicks, fileDialogSuppressedDuringEntryClick, dialogGuardActive };
  };

  // 17 originals + 6 replacements (input already in DOM): zero `.entry` clicks -> zero OS file dialogs!
  const r17 = await runScenario(17, newFiles, { inputInitiallyMounted: true });
  assert.equal(r17.entryClicks, 0);
  assert.equal(r17.minBeforeFirstNew, 12);
  assert.equal(r17.maxObserved, 18);
  assert.equal(r17.items.length, 6);
  assert.ok(r17.items.every(x => x.startsWith('new-')));

  // Lazy-mounted input fallback: clicks `.entry` once with native file-chooser suppressed and cleans up guard
  const rLazy = await runScenario(3, newFiles, { inputInitiallyMounted: false });
  assert.equal(rLazy.entryClicks, 1);
  assert.equal(rLazy.fileDialogSuppressedDuringEntryClick, true);
  assert.equal(rLazy.dialogGuardActive, false);
  assert.equal(rLazy.items.length, 6);

  // 18 originals + 18 replacements: retains 1 anchor before first upload, peaks <= 18, ends with 18 new
  const eighteenFiles = [];
  for (let i = 1; i <= 18; i += 1) {
    const fp = path.join(dir, `full-${i}.png`);
    await fs.writeFile(fp, `full-${i}`);
    eighteenFiles.push(fp);
  }
  const r18 = await runScenario(18, eighteenFiles);
  assert.equal(r18.entryClicks, 0);
  assert.equal(r18.minBeforeFirstNew, 1);
  assert.ok(r18.maxObserved <= 18);
  assert.equal(r18.items.length, 18);
  assert.ok(r18.items.every(x => x.startsWith('new-')));
});

test('replaceImages falls back to direct Vue DOM .close-btn.click() when native coordinate click misses multi-row hoverShow tiles', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-dom-close-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const newFiles = [];
  for (let i = 1; i <= 6; i += 1) {
    const fp = path.join(dir, `0${i}.png`);
    await fs.writeFile(fp, `slide-${i}`);
    newFiles.push(fp);
  }

  const items = Array.from({ length: 14 }, (_, i) => `old-${i + 1}`);
  let domFallbackClicks = 0;
  const win = {};
  const page = {
    wait: async () => {},
    hover: async () => {},
    click: async () => {
      // Simulate multi-row sticky header / lost :hover where native coordinate click hits header and leaves items untouched
    },
    evaluate: async (source) => {
      if (source === "document.querySelectorAll('.img-container').length") return items.length;
      if (source.startsWith('(sel => Boolean(document.querySelector(sel)))(')) return true;
      if (source.includes("document.querySelector('.img-container .close-btn')")) {
        domFallbackClicks += 1;
        items.shift();
        return true;
      }
      if (source === 'window.__stewardUploadFiles = []; window.__stewardUploadParts = []; true') {
        win.parts = [];
        win.files = [];
        return true;
      }
      if (source === 'window.__stewardUploadParts = []; true') {
        win.parts = [];
        return true;
      }
      if (source.includes('window.__stewardUploadParts.push')) {
        const m = source.match(/\("([^"]+)"\)$/);
        const buf = Buffer.from(m[1], 'base64');
        win.parts.push(buf);
        return buf.length;
      }
      if (source.includes('window.__stewardUploadFiles.push')) {
        const size = win.parts.reduce((acc, b) => acc + b.length, 0);
        win.files.push(size);
        win.parts = [];
        return { ok: true, size };
      }
      if (source.includes('new DataTransfer()')) {
        const cnt = win.files.length;
        win.files = [];
        if (items.length >= 18) return { ok: false, error: '18-image ceiling exceeded' };
        items.push(`new-${items.length + 1}`);
        return { ok: true, count: cnt };
      }
      if (source.includes('delete window.__stewardUploadFiles')) return true;
      throw new Error(`Unexpected evaluate: ${source}`);
    },
  };

  await replaceImages(page, newFiles);
  assert.equal(domFallbackClicks, 14);
  assert.equal(items.length, 6);
  assert.ok(items.every(x => x.startsWith('new-')));
});

test('submitEdit catches transient API/Shadow-DOM 原内容已删除 errors without retries and ignores editor body prose', async () => {
  let publishes = 0;
  const win = {};
  const host = {
    offsetParent: {},
    disabled: false,
    className: '',
    hasAttribute: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    _onPublish() {
      publishes += 1;
      win.__stewardSubmitWatch?.apiErrors.push('发布失败，此草稿原笔记不可用，请重新创建 (code=-9129)');
    },
  };
  const editorNode = {
    innerText: '历史文献考据：某中世纪手抄本原内容已删除。',
    textContent: '历史文献考据：某中世纪手抄本原内容已删除。',
  };
  const targetEditHref = editUrl('000000000000000000000001', 'video');
  const successHref = targetEditHref.replace('/publish/update', '/publish/editSuccess').split('?')[0];
  const livePage = {
    cdp: async () => ({}),
    wait: async () => {},
    evaluate: async source => evaluate(source, {
      window: win,
      location: { href: targetEditHref },
      document: {
        documentElement: null,
        body: {
          innerText: '发布笔记\n历史文献考据：某中世纪手抄本原内容已删除。',
          querySelectorAll: (sel) => sel.includes('tiptap') ? [editorNode] : [],
        },
        querySelectorAll: (sel) => {
          if (sel === 'xhs-publish-btn') return [host];
          if (sel.includes('tiptap')) return [editorNode];
          return [];
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    }),
  };
  await assert.rejects(submitEdit(livePage), error => error.code === 'deleted_manuscript_requires_republish');
  assert.equal(publishes, 1);

  let pollCount = 0;
  const okHost = { ...host, _onPublish() {} };
  const proseSafePage = {
    cdp: async () => ({}),
    wait: async () => {},
    evaluate: async source => {
      const href = pollCount >= 1 ? successHref : targetEditHref;
      if (String(source).includes('deletedSource')) pollCount += 1;
      return evaluate(source, {
        window: {},
        location: { href },
        document: {
          documentElement: null,
          body: {
            innerText: '发布笔记\n历史文献考据：某中世纪手抄本原内容已删除。',
            querySelectorAll: (sel) => sel.includes('tiptap') ? [editorNode] : [],
          },
          querySelectorAll: (sel) => {
            if (sel === 'xhs-publish-btn') return [okHost];
            if (sel.includes('tiptap')) return [editorNode];
            return [];
          },
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      });
    },
  };
  assert.equal(await submitEdit(proseSafePage), '_onPublish');
});

test('live-CDP replaceImages uploads 6 slides in a single multi-file DataTransfer batch and fast-trims originals via direct DOM .close-btn.click()', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-batch-cdp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const newFiles = [];
  for (let i = 1; i <= 6; i += 1) {
    const fp = path.join(dir, `0${i}.png`);
    await fs.writeFile(fp, `slide-payload-${i}`);
    newFiles.push(fp);
  }
  const items = Array.from({ length: 10 }, (_, i) => `old-${i + 1}`);
  let dataTransferEvents = 0;
  let hoverCalls = 0;
  let batchFilesPushed = [];
  let parts = [];
  const livePage = {
    cdp: async () => ({}),
    wait: async () => {},
    hover: async () => { hoverCalls += 1; },
    click: async () => {},
    evaluate: async (source) => {
      if (source === "document.querySelectorAll('.img-container').length") return items.length;
      if (source.startsWith('(sel => Boolean(document.querySelector(sel)))(')) return true;
      if (source.includes("const btn = document.querySelector('.img-container .close-btn')")) {
        items.shift();
        return items.length;
      }
            if (source.includes('window.__stewardUploadFiles = []')) {
        batchFilesPushed = [];
        parts = [];
        return true;
      }
      if (source === 'window.__stewardUploadParts = []; true') {
        parts = [];
        return true;
      }
      if (source.includes('window.__stewardUploadParts.push')) {
        const m = source.match(/\("([^"]+)"\)$/);
        const buf = Buffer.from(m[1], 'base64');
        parts.push(buf);
        return buf.length;
      }
      if (source.includes('window.__stewardUploadFiles.push')) {
        const size = parts.reduce((a, b) => a + b.length, 0);
        batchFilesPushed.push(size);
        parts = [];
        return { ok: true, size };
      }
      if (source.includes('const stagedFiles = window.__stewardUploadFiles')) {
        dataTransferEvents += 1;
        for (let k = 0; k < batchFilesPushed.length; k += 1) {
          items.push(`new-${k + 1}`);
        }
        const count = batchFilesPushed.length;
        batchFilesPushed = [];
        return { ok: true, count };
      }
      if (source.includes('delete window.__stewardUploadFiles')) return true;
      throw new Error(`Unexpected evaluate in live-CDP batch test: ${source}`);
    },
  };
  await replaceImages(livePage, newFiles);
  assert.equal(dataTransferEvents, 1, 'Expected all 6 slides to attach in a single DataTransfer event');
  assert.equal(hoverCalls, 0, 'Expected direct Vue DOM .close-btn.click() fast path with zero slow CDP hovers');
  assert.equal(items.length, 6);
  assert.ok(items.every(x => x.startsWith('new-')));
});

test('replaceVideo invokes onUploadStarted immediately after attachment so copy/topics fill while MP4 uploads', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-video-overlap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'clip.mp4');
  await fs.writeFile(video, 'synthetic video');
  const editor = videoEditor();
  const order = [];
  const origSetFile = editor.page.setFileInput.bind(editor.page);
  editor.page.setFileInput = async (...args) => {
    order.push('video_attached');
    return origSetFile(...args);
  };
  const evidence = await replaceVideo(editor.page, video, 60_000, {
    onUploadStarted: async () => { order.push('copy_filled_during_upload'); },
  });
  assert.deepEqual(order, ['video_attached', 'copy_filled_during_upload']);
  assert.equal(evidence.prepared.src, 'blob:prepared-video');
});

test('delete-note search filter applies keyword query and scroll helper prefers .note-card ancestor over sidebar', () => {
  const dispatched = [];
  let clickedTrigger = false;
  let storedValue = '';
  class MockInput {
    constructor() { this.value = ''; }
    focus() { dispatched.push('focus'); }
    getAttribute(name) { return name === 'placeholder' ? '搜索已发布笔记' : ''; }
    getBoundingClientRect() { return { width: 220, height: 32 }; }
    closest(sel) {
      if (sel.includes('.note-card')) return null;
      return {
        querySelector: () => ({
          getBoundingClientRect: () => ({ width: 24, height: 24 }),
          click: () => { clickedTrigger = true; },
        }),
      };
    }
    dispatchEvent(ev) { dispatched.push(ev.type); }
  }
  const input = new MockInput();
  Object.defineProperty(MockInput.prototype, 'value', {
    get() { return storedValue; },
    set(v) { storedValue = v; },
    configurable: true,
  });
  const searchRes = evaluate(deleteNoteTest.buildApplySearchQueryScript('药箱里放什么'), {
    document: { querySelectorAll: () => [input] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLInputElement: MockInput,
    Event: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type) { this.type = type; } },
  });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.applied, true);
  assert.equal(storedValue, '药箱里放什么');
  assert.ok(dispatched.includes('input') && dispatched.includes('keydown'));
  assert.equal(clickedTrigger, true);

  const sidebar = { tagName: 'DIV', className: 'sidebar-nav', scrollHeight: 1500, clientHeight: 500, scrollTop: 0, parentElement: null };
  const listScroller = { tagName: 'DIV', className: 'note-list-container', scrollHeight: 4000, clientHeight: 600, scrollTop: 0, parentElement: null };
  const card = { parentElement: listScroller };
  const scrollRes = evaluate(deleteNoteTest.buildIncrementalScrollScript(), {
    document: {
      body: {},
      documentElement: { scrollHeight: 4000 },
      querySelector: sel => sel.includes('.note-card') ? card : null,
      querySelectorAll: () => [sidebar, listScroller],
    },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    window: { scrollY: 0, scrollBy: () => {} },
  });
  assert.equal(scrollRes.found, true);
  assert.equal(sidebar.scrollTop, 0, 'Sidebar must not be scrolled');
  assert.ok(listScroller.scrollTop > 0, 'Note list ancestor must be scrolled');

  storedValue = '';
  const punctRes = evaluate(deleteNoteTest.buildApplySearchQueryScript('复查为什么同时看多个器官？'), {
    document: { querySelectorAll: () => [input] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLInputElement: MockInput,
    Event: class { constructor(type) { this.type = type; } },
    KeyboardEvent: class { constructor(type) { this.type = type; } },
  });
  assert.equal(punctRes.ok, true);
  assert.equal(storedValue, '复查为什么同时看多个器官');

  const reviewHit = evaluate(deleteNoteTest.buildProbeInReviewScript('6af900d60000000025013038'), {
    document: {
      querySelectorAll: () => [
        {
          getAttribute: () => JSON.stringify({ noteTarget: { value: { noteId: '6af900d60000000025013038' } } }),
          closest: () => ({ querySelector: () => ({ textContent: '复查为什么同时看多个器官？' }) }),
        },
      ],
    },
  });
  assert.equal(reviewHit.inReview, true);
  assert.equal(reviewHit.title, '复查为什么同时看多个器官？');

  const reviewMiss = evaluate(deleteNoteTest.buildProbeInReviewScript('6af900d60000000025013038'), {
    document: {
      querySelectorAll: () => [
        {
          getAttribute: () => JSON.stringify({ noteTarget: { value: { noteId: 'aaaaaaaaaaaaaaaaaaaaaaaa' } } }),
          closest: () => ({ querySelector: () => ({ textContent: '其他笔记' }) }),
        },
      ],
    },
  });
  assert.equal(reviewMiss.inReview, false);
});

