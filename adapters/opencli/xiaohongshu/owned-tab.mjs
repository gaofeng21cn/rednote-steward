import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const runtimeDirectory = path.dirname(fileURLToPath(import.meta.resolve('@jackwener/opencli/registry')));
const daemonClientUrl = pathToFileURL(path.join(runtimeDirectory, 'browser', 'daemon-client.js')).href;
let sendCommandPromise;

function daemonSendCommand() {
  sendCommandPromise ??= import(daemonClientUrl).then(module => module.sendCommand);
  return sendCommandPromise;
}

export function resolveFailureSnapshotsDir(env = process.env) {
  if (env.XHS_OPS_FAILURE_SCREENSHOT === '0') return null;
  const explicit = String(env.XHS_OPS_FAILURE_SNAPSHOT_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  const runtimeRoot = String(env.OPL_PUB03_RUNTIME_ROOT || '').trim();
  if (runtimeRoot) return path.resolve(runtimeRoot, 'failures');
  const stewardRoot = String(env.XHS_OPS_HOME || env.XHS_OPS_STATE_ROOT || '').trim();
  if (stewardRoot) return path.resolve(stewardRoot, 'runtime', 'failures');
  return null;
}

async function pruneFailureSnapshots(failuresDir, maxSnapshots = 40) {
  const cap = Math.max(4, Number(maxSnapshots) || 40);
  const entries = await fsp.readdir(failuresDir, { withFileTypes: true }).catch(() => []);
  const jpgs = entries
    .filter(e => e.isFile() && e.name.startsWith('failure-') && e.name.endsWith('.jpg'))
    .map(e => e.name)
    .sort();
  if (jpgs.length <= cap) return;
  const excess = jpgs.slice(0, jpgs.length - cap);
  for (const jpgName of excess) {
    const stem = jpgName.slice(0, -4);
    await fsp.rm(path.join(failuresDir, jpgName), { force: true }).catch(() => {});
    await fsp.rm(path.join(failuresDir, `${stem}.json`), { force: true }).catch(() => {});
  }
}

export async function captureOwnedTabFailureSnapshot(page, error, {
  env = process.env,
  report = console.error,
  maxSnapshots = 40,
} = {}) {
  const failuresDir = resolveFailureSnapshotsDir(env);
  if (!failuresDir) return null;
  if (typeof page?.screenshot !== 'function') return null;
  if (!page._page) return null;

  await fsp.mkdir(failuresDir, { recursive: true, mode: 0o700 });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeCtx = String(page.contextId || page.session || 'tab')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .slice(-32);
  const nonce = Math.random().toString(36).slice(2, 7);
  const stem = `failure-${ts}-${safeCtx}-${nonce}`;
  const jpgPath = path.join(failuresDir, `${stem}.jpg`);
  const metaPath = path.join(failuresDir, `${stem}.json`);

  const base64 = await page.screenshot({
    path: jpgPath,
    format: 'jpeg',
    quality: 72,
    fullPage: false,
  });
  if (!fs.existsSync(jpgPath) && typeof base64 === 'string' && base64.length > 0) {
    await fsp.writeFile(jpgPath, Buffer.from(base64, 'base64'), { mode: 0o600 });
  }
  let currentUrl = null;
  if (typeof page.getCurrentUrl === 'function') {
    currentUrl = await Promise.resolve(page.getCurrentUrl()).catch(() => null);
  } else if (typeof page._lastUrl === 'string') {
    currentUrl = page._lastUrl;
  }
  const meta = {
    schema: 'rednote.steward.failure_snapshot.v1',
    capturedAt: new Date().toISOString(),
    session: page.session || null,
    contextId: page.contextId || null,
    pageTarget: page._page || null,
    url: currentUrl,
    errorMessage: error instanceof Error ? error.message : String(error ?? 'unknown'),
    imagePath: jpgPath,
  };
  await fsp.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  await pruneFailureSnapshots(failuresDir, maxSnapshots).catch(() => {});
  try {
    report(`[failure-snapshot] archived ${jpgPath}`);
  } catch {}
  return { jpgPath, metaPath, meta };
}

/**
 * Remove the exact Xiaohongshu adapter-owned tab instead of navigating it to
 * about:blank. Before removal, replace its document in place so editor
 * listeners cannot hold the tab open with a beforeunload prompt. Browser
 * Bridge 1.0.26 then removes the known adapter tab by its owned lease identity.
 */
export async function closeOwnedTab(page, { sendCommand, clearDocument } = {}) {
  if (typeof page?.session !== 'string' || !page.session.trim()) return { skipped: 'no-adapter-session' };
  if (page.surface !== 'adapter') return { skipped: 'not-adapter-surface' };
  const prefix = 'site:xiaohongshu:';
  if (!page.session.startsWith(prefix) || !page.session.slice(prefix.length).trim()) {
    return { skipped: 'not-xiaohongshu-adapter-session' };
  }
  if (page.siteSession === 'persistent') return { skipped: 'persistent-session' };
  const send = sendCommand ?? await daemonSendCommand();
  const scope = {
    session: page.session, surface: 'adapter',
    ...(page.contextId ? { contextId: page.contextId } : {}),
    ...(page.windowMode ? { windowMode: page.windowMode } : {}),
  };
  let preparedForClose = false;
  if (typeof page._page === 'string' && page._page && typeof (clearDocument ?? page.evaluate) === 'function') {
    try {
      const tabs = await send('tabs', { ...scope, op: 'list' });
      if (!Array.isArray(tabs) || tabs.length !== 1 || tabs[0].page !== page._page) {
        return { skipped: 'page-identity-mismatch', preparedForClose: false };
      }
      await send('tabs', { ...scope, op: 'select', page: page._page });
      await (clearDocument ?? (source => page.evaluate(source)))(`(() => {
        window.onbeforeunload = null;
        document.open();
        document.write('');
        document.close();
        return true;
      })()`);
      preparedForClose = true;
    } catch {
      // Closing the owned tab can still succeed when the document is already
      // gone or no longer executable. Keep cleanup diagnostics secondary.
    }
  }
  const result = await send('close-owned-tab', scope);
  return { ...result, preparedForClose };
}

const explicitlyTrue = value => value === true || value === 'true';

// OpenCLI consumes common options before invoking the adapter. Carry only its
// explicit retention intent across that boundary; reset inherited signals.
export function configureOwnedTabRetention(argv, command, env = process.env) {
  const modes = new Map(['--profile', '--window', '--site-session', '--keep-tab', '-f', '--format', '--trace']
    .map(name => [name, 'required']));
  for (const arg of command?.args || []) {
    if (!arg.positional) modes.set(`--${arg.name}`, arg.required || arg.valueRequired ? 'required' : 'optional');
  }
  let keepTab = false, persistent = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    const split = token.indexOf('=');
    const key = split < 0 ? token : token.slice(0, split);
    if (!modes.has(key)) continue;
    const mode = modes.get(key);
    const value = split >= 0 ? token.slice(split + 1)
      : mode === 'required' || (argv[i + 1] && !argv[i + 1].startsWith('-')) ? argv[++i] : undefined;
    if (key === '--keep-tab') keepTab = value === 'true';
    if (key === '--site-session') persistent = value === 'persistent';
  }
  env.REDNOTE_STEWARD_KEEP_TAB = keepTab || persistent ? '1' : '0';
}

/**
 * Close a one-shot adapter's owned tab on success or failure. Prepared
 * composers and explicitly retained/persistent sessions remain available.
 * On failure, captures a compact CDP JPEG snapshot before tab disposal when
 * runtime failure snapshot archival is enabled.
 */
export function withOwnedTabCleanup(fn, { close = closeOwnedTab, report = console.error, env = process.env } = {}) {
  return async (...args) => {
    const [page, kwargs] = args;
    const keep = explicitlyTrue(kwargs?.['prepare-only']) || explicitlyTrue(kwargs?.prepareOnly) ||
      explicitlyTrue(kwargs?.['keep-tab']) || explicitlyTrue(kwargs?.keepTab) ||
      page?.siteSession === 'persistent' || env.REDNOTE_STEWARD_KEEP_TAB === '1';
    try {
      return await fn(...args);
    } catch (operationError) {
      try {
        await captureOwnedTabFailureSnapshot(page, operationError, { env, report });
      } catch {
        // Snapshot archival must never mask or alter the business error.
      }
      throw operationError;
    } finally {
      if (!keep) {
        try {
          await close(page);
        } catch (cleanupError) {
          try { report('OpenCLI owned-tab cleanup failed', cleanupError); }
          catch { /* Diagnostics must preserve the original outcome too. */ }
        }
      }
    }
  };
}
