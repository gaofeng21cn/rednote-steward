/**
 * Lock-screen and window-occlusion immunity for Chromium/OpenCLI tabs on macOS.
 *
 * When macOS locks the screen (`CGSSessionScreenIsLocked = true`) or another
 * window occludes Chrome without `--disable-features=MacWebContentsOcclusion`,
 * Chromium marks the WebContents hidden (`document.hidden === true`), pauses
 * native `window.requestAnimationFrame`, and stalls CSS modal close transitions.
 * Xiaohongshu's Mojito canvas cover cropper and Vue `<Transition>` dialogs
 * otherwise stall at confirmation (`confirmed cover and closed editor timed out`).
 *
 * Combining a self-healing 24ms `requestAnimationFrame` watchdog, visibility
 * normalization, zero-duration modal transitions while natively occluded, and a
 * tiny 32x32 `Page.captureScreenshot` C++ compositor `BeginMainFrame` pump keeps
 * publishing and in-place editing 100% functional without unlocking the screen.
 */

export const LOCKFREE_INIT_SCRIPT = `(() => {
  const nativeHiddenGetter = (() => {
    try {
      return Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')?.get
        || Object.getOwnPropertyDescriptor(document, 'hidden')?.get
        || null;
    } catch {
      return null;
    }
  })();

  const isNativelyOccluded = () => {
    try {
      return typeof nativeHiddenGetter === 'function' ? Boolean(nativeHiddenGetter.call(document)) : false;
    } catch {
      return false;
    }
  };

  if (typeof window !== 'undefined' && !window.__stewardLockFreeInstalled) {
    window.__stewardLockFreeInstalled = true;
    window.__stewardIsNativelyOccluded = isNativelyOccluded;

    try {
      Object.defineProperty(Document.prototype, 'visibilityState', {
        configurable: true,
        enumerable: true,
        get: () => 'visible',
      });
      Object.defineProperty(Document.prototype, 'hidden', {
        configurable: true,
        enumerable: true,
        get: () => false,
      });
      Object.defineProperty(Document.prototype, 'webkitVisibilityState', {
        configurable: true,
        enumerable: true,
        get: () => 'visible',
      });
      Object.defineProperty(Document.prototype, 'webkitHidden', {
        configurable: true,
        enumerable: true,
        get: () => false,
      });
    } catch {}

    try {
      Document.prototype.hasFocus = () => true;
    } catch {}

    const origRAF = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : null;
    const origCAF = typeof window.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame.bind(window)
      : null;

    if (origRAF) {
      let nextId = 1;
      const pending = new Map();
      window.requestAnimationFrame = callback => {
        if (typeof callback !== 'function') return origRAF(callback);
        const id = nextId++;
        const entry = { done: false, rafId: null, timerId: null };
        pending.set(id, entry);
        const fire = ts => {
          if (entry.done) return;
          entry.done = true;
          pending.delete(id);
          if (entry.rafId !== null && origCAF) {
            try { origCAF(entry.rafId); } catch {}
          }
          if (entry.timerId !== null) {
            clearTimeout(entry.timerId);
          }
          callback(typeof ts === 'number' ? ts : (typeof performance !== 'undefined' ? performance.now() : Date.now()));
        };
        try {
          entry.rafId = origRAF(ts => fire(ts));
        } catch {}
        entry.timerId = setTimeout(() => fire(typeof performance !== 'undefined' ? performance.now() : Date.now()), 24);
        return id;
      };
      window.cancelAnimationFrame = id => {
        const entry = pending.get(id);
        if (!entry) {
          if (origCAF) {
            try { origCAF(id); } catch {}
          }
          return;
        }
        entry.done = true;
        pending.delete(id);
        if (entry.rafId !== null && origCAF) {
          try { origCAF(entry.rafId); } catch {}
        }
        if (entry.timerId !== null) {
          clearTimeout(entry.timerId);
        }
      };
    }

    if (isNativelyOccluded()) {
      try {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
      } catch {}
    }
  }

  const occluded = typeof window !== 'undefined' && typeof window.__stewardIsNativelyOccluded === 'function'
    ? window.__stewardIsNativelyOccluded()
    : isNativelyOccluded();

  if (typeof document !== 'undefined' && document.head && typeof document.createElement === 'function') {
    const existing = document.getElementById('__steward_lockfree_css');
    if (occluded && !existing) {
      const style = document.createElement('style');
      style.id = '__steward_lockfree_css';
      style.textContent = '*, *::before, *::after { transition-duration: 0.001s !important; transition-delay: 0s !important; animation-duration: 0.001s !important; animation-delay: 0s !important; }';
      document.head.appendChild(style);
    } else if (!occluded && existing) {
      existing.remove();
    }
  }

  return { installed: true, nativelyOccluded: occluded };
})()`;

/**
 * Trigger a 32x32 CDP `Page.captureScreenshot` without device-metrics overrides.
 * In Chromium `PageHandler::CaptureScreenshot`, this temporarily increments the
 * WebContents video-capturer count and forces Blink's compositor (`cc::Scheduler`)
 * to execute a real `BeginMainFrame` + layout + paint + commit cycle even while
 * macOS `loginwindow` lock screen occludes the Chrome window.
 */
export async function pumpCompositorFrame(page) {
  if (!page || typeof page.cdp !== 'function') return false;
  try {
    await page.cdp('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 10,
      clip: { x: 0, y: 0, width: 32, height: 32, scale: 1 },
    });
    return true;
  } catch {
    return false;
  }
}

export async function ensureLockFreePage(page, { force = false } = {}) {
  if (!page || typeof page.evaluate !== 'function') return null;
  if (!force && typeof page.cdp !== 'function') return null;
  let state = null;
  try {
    state = await page.evaluate(LOCKFREE_INIT_SCRIPT);
  } catch {
    state = null;
  }
  await pumpCompositorFrame(page);
  return state;
}
