import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildIdentity, readJson, PACKAGE_ROOT } from './build.mjs';
import { getAccount, listAccounts, stateRoot } from './config.mjs';
import { runOpencli, verifiedIdentity } from './opencli.mjs';
import { inspectAccountOwner } from './owner.mjs';
import { openWalSqliteDb } from './sqlite-util.mjs';

const exec = promisify(execFile);
const OWNED_TAB_MINIMUM_BRIDGE = '1.0.26';
const OWNED_TAB_BRIDGE_REPAIR = 'Run xhs-ops setup --browser-extension to prepare the current Browser Bridge, then load or reload that version in chrome://extensions and repeat doctor.';
const CAPABILITY_FILES = {
  imagePublish: 'adapters/opencli/xiaohongshu/steward-publish.js', videoPublish: 'adapters/opencli/xiaohongshu/steward-publish.js',
  customVideoCover: 'adapters/opencli/xiaohongshu/cover-editor.mjs', nativeTopics: 'adapters/opencli/xiaohongshu/editor-helpers.mjs',
  declarations: 'adapters/opencli/xiaohongshu/declarations.mjs', editTextAndTopics: 'adapters/opencli/xiaohongshu/edit-note.js',
  replaceVideo: 'adapters/opencli/xiaohongshu/edit-note.js', sameNoteReadback: 'adapters/opencli/xiaohongshu/steward-read-note.js',
  ownedTabCleanup: 'adapters/opencli/xiaohongshu/owned-tab.mjs',
};

function ownedTabCompat(version) {
  const obs = typeof version === 'string' ? version.trim() : '';
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(obs);
  if (!m) return { state: 'unknown', minimumVersion: OWNED_TAB_MINIMUM_BRIDGE, observedVersion: null };
  const vals = m.slice(1).map((v) => Number(v || 0)), min = [1, 0, 26, 0];
  const diff = vals.findIndex((v, i) => v !== min[i]);
  return { state: diff === -1 || vals[diff] >= min[diff] ? 'compatible' : 'unavailable', minimumVersion: OWNED_TAB_MINIMUM_BRIDGE, observedVersion: obs };
}

function browserStatus(value) {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== 'object') return { state: 'unknown', cliVersion: null, daemonVersion: null, extensionVersion: null, profiles: [], connectivity: 'unknown', issues: [] };
  return {
    state: row.extensionConnected === true ? 'connected' : row.daemonRunning === false ? 'not_running' : row.extensionConnected === false ? 'disconnected' : 'unknown',
    cliVersion: row.cliVersion ?? null, daemonVersion: row.daemonVersion ?? null, extensionVersion: row.extensionVersion ?? null,
    profiles: Array.isArray(row.profiles) ? row.profiles.map((p) => ({ contextId: p.contextId ?? null, connected: p.connected ?? null, extensionVersion: p.extensionVersion ?? null })) : [],
    connectivity: row.connectivity?.ok === true ? 'passed' : row.connectivity?.ok === false ? 'failed' : 'unknown',
    issues: Array.isArray(row.issues) ? row.issues : [],
  };
}

async function probeBrowser(profile) {
  if (process.env.XHS_OPS_OPENCLI_BIN) return runOpencli(['doctor'], { timeoutMs: 60_000, profile });
  const runtime = path.dirname(fileURLToPath(import.meta.resolve('@jackwener/opencli/registry')));
  const pkg = await readJson(path.resolve(runtime, '../../package.json'), {});
  const script = `const {runBrowserDoctor}=await import(${JSON.stringify(pathToFileURL(path.join(runtime, 'doctor.js')).href)}); console.log(JSON.stringify(await runBrowserDoctor({cliVersion:${JSON.stringify(pkg.version)}})));`;
  try {
    const { stdout, stderr } = await exec(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...(profile ? { OPENCLI_PROFILE: profile } : {}) }, timeout: 25_000, maxBuffer: 1024 * 1024 });
    const json = JSON.parse(stdout.trim());
    return { exitCode: json.connectivity?.ok && json.extensionConnected ? 0 : 1, json, stdout, stderr };
  } catch (err) { return { exitCode: 1, json: null, stdout: err.stdout || '', stderr: err.stderr || err.message }; }
}

async function accountReport(account, { selected, home, identityProbe, ownerProbe }) {
  const owner = await ownerProbe({ userId: account.userId, profile: account.profile }, { home });
  let identity = { state: selected ? 'not_checked' : 'not_requested' };
  if (selected) try {
    const v = await identityProbe(account);
    identity = { state: v?.logged_in !== true ? 'login_required' : v?.userId === account.userId ? 'verified' : 'mismatch', userId: v?.userId ?? null, loggedIn: v?.logged_in === true };
  } catch (e) { identity = { state: /identity mismatch/i.test(e.message) ? 'mismatch' : /login/i.test(e.message) ? 'login_required' : 'failed', error: e.message }; }
  return { alias: account.alias, userId: account.userId, profile: account.profile, owner, identity };
}

export async function diagnose({ accountAlias, root = PACKAGE_ROOT, home = stateRoot(), browserProbe = probeBrowser, identityProbe = verifiedIdentity, accountReader = listAccounts, selectedAccountReader = getAccount, ownerProbe = inspectAccountOwner } = {}) {
  const build = await buildIdentity(root);
  const installRoot = path.resolve(process.env.XHS_OPS_INSTALL_ROOT || path.join(os.homedir(), '.local/share/rednote-steward/app'));
  const [installReceipt, stateReceipt] = await Promise.all([readJson(path.join(installRoot, 'install.json')), readJson(path.join(home, 'installation.json'))]);
  const chosen = accountAlias ? selectedAccountReader(accountAlias) : null;
  const browserResult = await browserProbe(chosen?.profile);
  const browser = browserStatus(browserResult.json), compat = ownedTabCompat(browser.extensionVersion);
  const accounts = await Promise.all(accountReader().map((it) => accountReport(it, { selected: it.alias === accountAlias, home, identityProbe, ownerProbe })));
  const browserCheck = browserResult.exitCode !== 0 || ['disconnected', 'not_running'].includes(browser.state) || browser.connectivity === 'failed' ? 'failed' : browser.state === 'unknown' ? 'unknown' : 'passed';
  const selected = accounts.find((i) => i.alias === accountAlias);
  const checks = [
    { name: 'node', status: Number(process.versions.node.split('.')[0]) >= 24 ? 'passed' : 'failed', detail: process.version },
    { name: 'source', status: build.sourceRevision ? 'known' : 'unknown', revision: build.sourceRevision, dirty: build.sourceDirty },
    { name: 'contentDigest', status: build.content.digest ? 'computed' : 'unknown', ...build.content },
    { name: 'releaseManifest', status: build.manifest.matched ? 'matched' : build.manifest.present ? 'mismatch' : 'absent', ...build.manifest },
    { name: 'opencli', status: browserCheck, packageVersion: build.dependencies['@jackwener/opencli'] ?? null, browser },
    { name: 'ownedTabCleanup', status: compat.state === 'unavailable' ? 'failed' : compat.state, bridgeCompatibility: compat },
    { name: 'installationReceipt', status: installReceipt ? (installReceipt.version === build.version ? 'matched' : 'different') : 'unknown', version: installReceipt?.version ?? null, sourceRevision: installReceipt?.sourceRevision ?? null, contentDigest: installReceipt?.contentDigest ?? null, stateReceiptVersion: stateReceipt?.version ?? null },
    { name: 'account', status: accountAlias ? (selected?.identity.state ?? 'unknown') : 'not_requested', alias: accountAlias ?? null },
  ];
  const capabilities = Object.fromEntries(await Promise.all(Object.entries(CAPABILITY_FILES).map(async ([k, rel]) => [k, { implementation: await fs.stat(path.join(root, rel)).then((s) => (s.isFile() ? 'present' : 'absent'), () => 'absent'), liveQualification: 'unknown' }])));
  capabilities.ownedTabCleanup.bridgeCompatibility = compat;
  if (compat.state === 'unavailable') capabilities.ownedTabCleanup.repair = OWNED_TAB_BRIDGE_REPAIR;
  capabilities.accountIdentity = { implementation: 'present', liveQualification: accountAlias ? (selected?.identity.state === 'verified' ? 'supported' : 'unavailable') : 'unknown' };
  capabilities.readInventory = { implementation: 'present', liveQualification: 'unknown', lastQualifiedAt: null };
  let state = { exists: false, schemaVersion: null, unresolved: [] };
  try {
    const db = openWalSqliteDb(path.join(home, 'xhs-ops.sqlite'), { readOnly: true, timeout: 5000 });
    if (db) try { state = { exists: true, schemaVersion: db.prepare('PRAGMA user_version').get().user_version, unresolved: db.prepare("SELECT id,account,state FROM tasks WHERE state IN ('running','submitted','needs_review')").all() }; } finally { db.close(); }
  } catch (e) { if (e.code !== 'ENOENT') state = { ...state, error: e.message }; }
  return {
    schemaVersion: 1, ok: checks.every((c) => !['failed', 'mismatch'].includes(c.status)) && !state.error && accounts.every((a) => a.owner.state !== 'conflict') && (!accountAlias || selected?.identity.state === 'verified'),
    generatedAt: new Date().toISOString(), runtime: { node: process.version, executable: process.execPath, platform: process.platform, arch: process.arch },
    build, installation: { installRoot, installedVersion: installReceipt?.version ?? null, installedSourceRevision: installReceipt?.sourceRevision ?? null, installedContentDigest: installReceipt?.contentDigest ?? null, currentVersion: build.version, stateRoot: home, state },
    browser, selectedAccount: chosen?.alias ?? null, accounts, capabilities, checks,
    next: [
      ...(browserCheck === 'failed' ? ['Open the bound Chrome profile and enable Browser Bridge, then repeat doctor.'] : []),
      ...(compat.state === 'unavailable' ? [OWNED_TAB_BRIDGE_REPAIR] : []),
      ...(accountAlias && selected?.identity.state !== 'verified' ? ['Sign in to the intended account and repeat account probe; retain its stable ID binding.'] : []),
      ...(accounts.some((a) => a.owner.state === 'conflict') ? ['Inspect account status and its exact previous home before a controlled ownership transfer.'] : []),
      'Publishing, custom covers and edits remain unknown until an explicitly authorized platform operation is read back.',
    ],
  };
}

export const redactHealth = (r) => ({
  schemaVersion: r.schemaVersion, ok: r.ok, generatedAt: r.generatedAt, redacted: true,
  runtime: { node: r.runtime.node, platform: r.runtime.platform, arch: r.runtime.arch },
  build: { product: r.build.product, version: r.build.version, sourceRevision: r.build.sourceRevision, sourceDirty: r.build.sourceDirty, content: r.build.content, manifest: r.build.manifest, dependencies: r.build.dependencies, browserBridgeVersion: r.build.browserBridge.version },
  installation: { installedVersion: r.installation.installedVersion, installedSourceRevision: r.installation.installedSourceRevision, installedContentDigest: r.installation.installedContentDigest, stateExists: r.installation.state.exists, schemaVersion: r.installation.state.schemaVersion, unresolvedCount: r.installation.state.unresolved.length },
  browser: { state: r.browser.state, cliVersion: r.browser.cliVersion, daemonVersion: r.browser.daemonVersion, extensionVersion: r.browser.extensionVersion, connectivity: r.browser.connectivity, connectedProfileCount: r.browser.profiles.length },
  accounts: r.accounts.map((a) => ({ ownerState: a.owner.state, identityState: a.identity.state, unresolvedLeaseCount: a.owner.leases?.length || 0 })),
  capabilities: r.capabilities, checks: r.checks.map((c) => ({ name: c.name, status: c.status })), next: r.next,
});
