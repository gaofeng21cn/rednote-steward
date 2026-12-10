import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { ensureLockFreePage, pumpCompositorFrame } from '../adapters/opencli/xiaohongshu/lockfree.mjs';

test('pumpCompositorFrame is a no-op without CDP and uses 32x32 Page.captureScreenshot clip with CDP', async () => {
  assert.equal(await pumpCompositorFrame(null), false);
  assert.equal(await pumpCompositorFrame({}), false);

  const calls = [];
  const page = {
    cdp: async (method, params) => {
      calls.push({ method, params });
      return { data: '' };
    },
  };
  assert.equal(await pumpCompositorFrame(page), true);
  assert.deepEqual(calls, [{
    method: 'Page.captureScreenshot',
    params: {
      format: 'jpeg',
      quality: 10,
      clip: { x: 0, y: 0, width: 32, height: 32, scale: 1 },
    },
  }]);
});

test('ensureLockFreePage overrides occluded visibilityState, drives stalled rAF via 24ms watchdog, and injects zero-transition CSS', async () => {
  const appendedStyles = [];
  class FakeDocument {
    head = {
      appendChild: el => appendedStyles.push(el),
    };
    getElementById(id) {
      return appendedStyles.find(el => el.id === id) || null;
    }
    createElement(tag) {
      return { tag, id: '', textContent: '', remove() {} };
    }
    dispatchEvent() {}
  }
  Object.defineProperty(FakeDocument.prototype, 'hidden', {
    configurable: true,
    get: () => true,
  });
  Object.defineProperty(FakeDocument.prototype, 'visibilityState', {
    configurable: true,
    get: () => 'hidden',
  });
  FakeDocument.prototype.hasFocus = () => false;

  const doc = new FakeDocument();
  let stalledNativeRafCalls = 0;
  const win = {
    requestAnimationFrame: () => {
      stalledNativeRafCalls += 1;
      // Simulate macOS lock-screen suspended compositor: native rAF never invokes callback.
      return 999;
    },
    cancelAnimationFrame: () => {},
    dispatchEvent: () => {},
  };

  const sandbox = {
    Document: FakeDocument,
    document: doc,
    window: win,
    Event: class { constructor(type) { this.type = type; } },
    performance: { now: () => 123.4 },
    setTimeout,
    clearTimeout,
  };

  let screenshots = 0;
  const page = {
    evaluate: async source => vm.runInNewContext(source, sandbox),
    cdp: async method => {
      if (method === 'Page.captureScreenshot') screenshots += 1;
      return { data: '' };
    },
  };

  const state = await ensureLockFreePage(page);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), { installed: true, nativelyOccluded: true });
  assert.equal(screenshots, 1);
  assert.equal(doc.hidden, false);
  assert.equal(doc.visibilityState, 'visible');
  assert.equal(doc.hasFocus(), true);
  assert.equal(appendedStyles.length, 1);
  assert.equal(appendedStyles[0].id, '__steward_lockfree_css');

  let firedTimestamp = null;
  await new Promise(resolve => {
    win.requestAnimationFrame(ts => {
      firedTimestamp = ts;
      resolve();
    });
  });
  assert.equal(stalledNativeRafCalls, 1);
  assert.equal(typeof firedTimestamp, 'number');
});
