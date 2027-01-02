import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const daemonClientUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.resolve('@jackwener/opencli/registry'))), 'browser', 'daemon-client.js')).href;
let sendPromise;
const daemonSend = () => (sendPromise ??= import(daemonClientUrl).then((m) => m.sendCommand));
const isTrue = (v) => v === true || v === 'true';

export function resolveFailureSnapshotsDir(env = process.env) {
  if (env.XHS_OPS_FAILURE_SCREENSHOT === '0') return null;
  if (env.XHS_OPS_FAILURE_SNAPSHOT_DIR?.trim()) return path.resolve(env.XHS_OPS_FAILURE_SNAPSHOT_DIR.trim());
  if (env.OPL_PUB03_RUNTIME_ROOT?.trim()) return path.resolve(env.OPL_PUB03_RUNTIME_ROOT.trim(), 'failures');
  const home = String(env.XHS_OPS_HOME || env.XHS_OPS_STATE_ROOT || '').trim();
  return home ? path.resolve(home, 'runtime', 'failures') : null;
}

export async function captureOwnedTabFailureSnapshot(page, error, { env = process.env, report = console.error, maxSnapshots = 40 } = {}) {
  const dir = resolveFailureSnapshotsDir(env);
  if (!dir || typeof page?.screenshot !== 'function' || !page._page) return null;
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const ctx = String(page.contextId || page.session || 'tab').replace(/[^A-Za-z0-9_-]+/g, '_').slice(-32);
  const stem = `failure-${new Date().toISOString().replace(/[:.]/g, '-')}-${ctx}-${Math.random().toString(36).slice(2, 7)}`;
  const jpgPath = path.join(dir, `${stem}.jpg`);
  const metaPath = path.join(dir, `${stem}.json`);
  const b64 = await page.screenshot({ path: jpgPath, format: 'jpeg', quality: 72, fullPage: false });
  if (!fs.existsSync(jpgPath) && typeof b64 === 'string' && b64.length) await fsp.writeFile(jpgPath, Buffer.from(b64, 'base64'), { mode: 0o600 });
  const url = typeof page.getCurrentUrl === 'function' ? await Promise.resolve(page.getCurrentUrl()).catch(() => null) : (page._lastUrl || null);
  const meta = {
    schema: 'rednote.steward.failure_snapshot.v1', capturedAt: new Date().toISOString(),
    session: page.session || null, contextId: page.contextId || null, pageTarget: page._page || null,
    url, errorMessage: error instanceof Error ? error.message : String(error ?? 'unknown'), imagePath: jpgPath,
  };
  await fsp.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  const jpgs = (await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile() && /^failure-.*\.jpg$/.test(e.name)).map((e) => e.name).sort();
  for (const old of jpgs.slice(0, Math.max(0, jpgs.length - Math.max(4, Number(maxSnapshots) || 40)))) {
    await fsp.rm(path.join(dir, old), { force: true }).catch(() => {});
    await fsp.rm(path.join(dir, `${old.slice(0, -4)}.json`), { force: true }).catch(() => {});
  }
  try { report(`[failure-snapshot] archived ${jpgPath}`); } catch {}
  return { jpgPath, metaPath, meta };
}

export async function closeOwnedTab(page, { sendCommand, clearDocument } = {}) {
  if (typeof page?.session !== 'string' || !page.session.trim()) return { skipped: 'no-adapter-session' };
  if (page.surface !== 'adapter') return { skipped: 'not-adapter-surface' };
  if (!page.session.startsWith('site:xiaohongshu:') || !page.session.slice(17).trim()) return { skipped: 'not-xiaohongshu-adapter-session' };
  if (page.siteSession === 'persistent') return { skipped: 'persistent-session' };
  const send = sendCommand ?? await daemonSend();
  const scope = { session: page.session, surface: 'adapter', ...(page.contextId ? { contextId: page.contextId } : {}), ...(page.windowMode ? { windowMode: page.windowMode } : {}) };
  let preparedForClose = false;
  if (typeof page._page === 'string' && page._page && typeof (clearDocument ?? page.evaluate) === 'function') {
    try {
      const tabs = await send('tabs', { ...scope, op: 'list' });
      if (!Array.isArray(tabs) || tabs.length !== 1 || tabs[0].page !== page._page) return { skipped: 'page-identity-mismatch', preparedForClose: false };
      await send('tabs', { ...scope, op: 'select', page: page._page });
      await (clearDocument ?? ((s) => page.evaluate(s)))(`(()=>{window.onbeforeunload = null;document.open();document.write('');document.close();return true;})()`);
      preparedForClose = true;
    } catch {}
  }
  return { ...(await send('close-owned-tab', scope)), preparedForClose };
}

export function configureOwnedTabRetention(argv, command, env = process.env) {
  const modes = new Map(['--profile', '--window', '--site-session', '--keep-tab', '-f', '--format', '--trace'].map((n) => [n, 'required']));
  for (const arg of command?.args || []) if (!arg.positional) modes.set(`--${arg.name}`, arg.required || arg.valueRequired ? 'required' : 'optional');
  let keepTab = false, persistent = false;
  for (let i = 0; i < argv.length && argv[i] !== '--'; i += 1) {
    const tok = argv[i], eq = tok.indexOf('='), key = eq < 0 ? tok : tok.slice(0, eq);
    if (!modes.has(key)) continue;
    const val = eq >= 0 ? tok.slice(eq + 1) : (modes.get(key) === 'required' || (argv[i + 1] && !argv[i + 1].startsWith('-')) ? argv[++i] : undefined);
    if (key === '--keep-tab') keepTab = val === 'true';
    if (key === '--site-session') persistent = val === 'persistent';
  }
  env.REDNOTE_STEWARD_KEEP_TAB = keepTab || persistent ? '1' : '0';
}

export function withOwnedTabCleanup(fn, { close = closeOwnedTab, report = console.error, env = process.env } = {}) {
  return async (...args) => {
    const [page, kwargs] = args;
    const keep = isTrue(kwargs?.['prepare-only']) || isTrue(kwargs?.prepareOnly) || isTrue(kwargs?.['keep-tab']) || isTrue(kwargs?.keepTab) || page?.siteSession === 'persistent' || env.REDNOTE_STEWARD_KEEP_TAB === '1';
    try { return await fn(...args); } catch (err) {
      await captureOwnedTabFailureSnapshot(page, err, { env, report }).catch(() => {});
      throw err;
    } finally {
      if (!keep) await close(page).catch((ce) => { try { report('OpenCLI owned-tab cleanup failed', ce); } catch {} });
    }
  };
}
