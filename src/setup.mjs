import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildIdentity } from './lib/build.mjs';

const exec = promisify(execFile);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_VERSION = '1.0.26', EXT_SHA256 = '2b2eff46fe4a21a0b02516e743005066e6317b48f15455c1c7b07f69ad7af211';
const EXT_URL = 'https://github.com/jackwener/OpenCLI/releases/download/v2.0.2/opencli-extension-v1.0.26.zip';
const digest = (v) => createHash('sha256').update(v).digest('hex');
const exists = (f) => fs.access(f).then(() => true, () => false);
const readJson = async (f, fb = null) => { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fb; throw e; } };
const saveJson = async (f, v) => { await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o700 }); const tmp = `${f}.${process.pid}.tmp`; await fs.writeFile(tmp, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 }); await fs.rename(tmp, f); };

function paths(o) {
  const stateRoot = path.resolve(o.stateRoot || process.env.XHS_OPS_HOME || path.join(os.homedir(), '.local/share/rednote-steward'));
  const installRoot = path.resolve(o.installRoot || process.env.XHS_OPS_INSTALL_ROOT || path.join(os.homedir(), '.local/share/rednote-steward/app'));
  return {
    stateRoot, installRoot, sourceRoot: path.resolve(o.sourceRoot || PACKAGE_ROOT),
    codexRoot: path.resolve(o.codexRoot || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')),
    binDir: path.resolve(o.binDir || process.env.XHS_OPS_BIN_DIR || path.join(os.homedir(), '.local/bin')),
    receipt: path.join(stateRoot, 'installation.json'), extension: path.join(installRoot, 'browser-bridge', EXT_VERSION),
  };
}

async function managedFile(src, target, receipt, stateRoot) {
  const content = await fs.readFile(src), hash = digest(content);
  const prev = receipt.files.find((e) => e.path === target);
  const cur = await fs.readFile(target).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (cur && digest(cur) === hash) return { path: target, status: 'current' };
  let backup = prev?.backup || null;
  if (cur && (!prev || digest(cur) !== prev.sha256)) {
    backup = path.join(stateRoot, 'installation-backups', `${digest(target).slice(0, 12)}-${Date.now()}`);
    await fs.mkdir(path.dirname(backup), { recursive: true, mode: 0o700 }); await fs.copyFile(target, backup);
  }
  await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content);
  receipt.files = [...receipt.files.filter((e) => e.path !== target), { path: target, sha256: hash, backup }];
  return { path: target, status: cur ? 'updated' : 'installed', ...(backup ? { backup } : {}) };
}

async function codexGet(cmd, codexRoot) {
  try {
    const { stdout } = await exec(cmd, ['mcp', 'get', 'rednote-steward', '--json'], { env: { ...process.env, CODEX_HOME: codexRoot }, timeout: 15_000 });
    return { available: true, config: JSON.parse(stdout) };
  } catch (e) {
    if (e.code === 'ENOENT') return { available: false, config: null };
    const detail = `${e.stderr || ''}${e.stdout || ''}`;
    if (/CODEX_HOME/.test(detail) && /does not exist/.test(detail)) return { available: true, config: null, needsDirectory: true };
    if (/not found|no mcp server|does not exist|unknown server/i.test(detail)) return { available: true, config: null };
    throw new Error(`Could not read Codex MCP configuration: ${detail.trim() || e.message}`);
  }
}

const sameCmd = (cfg, cmd, args = [], env = {}) => {
  const t = cfg?.transport || cfg, ae = t?.env || {};
  return t?.command === cmd && JSON.stringify(t.args || []) === JSON.stringify(args) && Object.keys(ae).length === Object.keys(env).length && Object.entries(env).every(([k, v]) => ae[k] === v);
};

async function registerMcp(p, opts, receipt) {
  const wrapper = path.join(p.binDir, 'rednote-steward-mcp');
  const command = await exists(wrapper) ? wrapper : process.execPath;
  const args = command === wrapper ? [] : [path.join(p.sourceRoot, 'src/mcp.mjs')];
  const env = { XHS_OPS_HOME: p.stateRoot }, config = { mcpServers: { 'rednote-steward': { command, args, env } } };
  const cc = opts.codexCommand || 'codex', ex = await codexGet(cc, p.codexRoot);
  if (!ex.available) return { status: 'manual', config, reason: 'Codex CLI is unavailable; use this configuration in an MCP client.' };
  if (ex.needsDirectory) await fs.mkdir(p.codexRoot, { recursive: true, mode: 0o700 });
  if (ex.config && sameCmd(ex.config, command, args, env)) return { status: 'current', config };
  if (ex.config && !sameCmd(ex.config, receipt.mcp?.command, receipt.mcp?.args, receipt.mcp?.env)) return { status: 'conflict', config, reason: 'A different rednote-steward MCP entry exists; its configuration was preserved.' };
  await exec(cc, ['mcp', 'add', '--env', `XHS_OPS_HOME=${p.stateRoot}`, 'rednote-steward', '--', command, ...args], { env: { ...process.env, CODEX_HOME: p.codexRoot }, timeout: 15_000 });
  if (!sameCmd((await codexGet(cc, p.codexRoot)).config, command, args, env)) throw new Error('Codex MCP registration readback did not match.');
  receipt.mcp = { command, args, env, codexRoot: p.codexRoot };
  return { status: 'installed', config };
}

async function prepareExtension(p) {
  if ((await readJson(path.join(p.extension, 'manifest.json')))?.version === EXT_VERSION) return { status: 'ready', path: p.extension, version: EXT_VERSION };
  const res = await fetch(EXT_URL, { signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`Browser Bridge download returned HTTP ${res.status}`);
  const archive = Buffer.from(await res.arrayBuffer());
  if (digest(archive) !== EXT_SHA256) throw new Error('Browser Bridge archive checksum did not match the pinned release.');
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'rednote-browser-'));
  try {
    const zip = path.join(stage, 'extension.zip'), unpacked = path.join(stage, 'unpacked');
    await fs.writeFile(zip, archive); await exec('unzip', ['-q', zip, '-d', unpacked]);
    const cands = [unpacked, ...(await fs.readdir(unpacked, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(unpacked, e.name))];
    let extRoot = null;
    for (const c of cands) if ((await readJson(path.join(c, 'manifest.json')))?.version === EXT_VERSION) extRoot = c;
    if (!extRoot) throw new Error('Browser Bridge archive has no matching manifest.');
    await fs.mkdir(path.dirname(p.extension), { recursive: true });
    if (await exists(p.extension)) await fs.rename(p.extension, `${p.extension}.backup-${Date.now()}`);
    await fs.cp(extRoot, p.extension, { recursive: true });
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
  return { status: 'ready', path: p.extension, version: EXT_VERSION };
}

async function uninstall(p, opts, receipt) {
  const changes = [], kept = [];
  for (const e of receipt.files) {
    if (!(await exists(e.path))) continue;
    if (digest(await fs.readFile(e.path)) !== e.sha256) { kept.push({ path: e.path, reason: 'modified since installation' }); continue; }
    if (e.backup && await exists(e.backup)) { await fs.copyFile(e.backup, e.path); changes.push({ path: e.path, status: 'restored' }); }
    else { await fs.unlink(e.path); changes.push({ path: e.path, status: 'removed' }); }
  }
  if (receipt.mcp) {
    const cc = opts.codexCommand || 'codex', ex = await codexGet(cc, receipt.mcp.codexRoot || p.codexRoot);
    if (ex.available && sameCmd(ex.config, receipt.mcp.command, receipt.mcp.args, receipt.mcp.env)) {
      await exec(cc, ['mcp', 'remove', 'rednote-steward'], { env: { ...process.env, CODEX_HOME: receipt.mcp.codexRoot || p.codexRoot }, timeout: 15_000 });
      changes.push({ name: 'rednote-steward MCP', status: 'removed' });
    } else if (ex.config) kept.push({ name: 'rednote-steward MCP', reason: 'configuration differs from installation' });
  }
  await saveJson(p.receipt, { ...receipt, files: [], mcp: null, uninstalledAt: new Date().toISOString() });
  return { ok: true, changes, kept, dataPreserved: p.stateRoot };
}

export async function setup(options = {}) {
  const p = paths(options);
  const receipt = await readJson(p.receipt, { schemaVersion: 1, product: 'rednote-steward', files: [], mcp: null });
  if (receipt.product !== 'rednote-steward' || !Array.isArray(receipt.files)) throw new Error('Installation record does not belong to RedNote Steward.');
  const build = await buildIdentity(p.sourceRoot);
  Object.assign(receipt, { version: build.version, sourceRevision: build.sourceRevision, sourceDirty: build.sourceDirty, contentDigest: build.content.digest, browserBridge: build.browserBridge });
  if (options.status) return { ok: true, ...p, build, installed: receipt.files, mcp: receipt.mcp, extensionReady: await exists(path.join(p.extension, 'manifest.json')) };
  if (options.uninstall) return uninstall(p, options, receipt);
  const checks = await Promise.all(['node_modules/@jackwener/opencli/package.json', 'src/opencli-runner.mjs', 'adapters/opencli'].map(async (rel) => ({ name: rel, ok: await exists(path.join(p.sourceRoot, rel)) })));
  const output = { ok: checks.every((c) => c.ok), checks, paths: p, integrations: {} };
  const skipInt = options['skip-integrations'] || options.skipIntegrations;
  if (!skipInt && options.skill) { output.integrations.skill = await managedFile(path.join(p.sourceRoot, 'skills/rednote-steward/SKILL.md'), path.join(p.codexRoot, 'skills/rednote-steward/SKILL.md'), receipt, p.stateRoot); await saveJson(p.receipt, receipt); }
  if (!skipInt && options.mcp) { output.integrations.mcp = await registerMcp(p, options, receipt); if (output.integrations.mcp.status === 'conflict') output.ok = false; await saveJson(p.receipt, receipt); }
  if ((options['browser-extension'] || options.browserExtension) && !(options['skip-browser-setup'] || options.skipBrowserSetup)) {
    try { output.integrations.browser = await prepareExtension(p); }
    catch (e) { output.integrations.browser = { status: 'needs_setup', error: e.message, download: EXT_URL }; output.ok = false; }
  }
  output.next = [
    'In Chrome, enable the OpenCLI Browser Bridge. For a new installation, open chrome://extensions and load the unpacked folder reported above.',
    'Sign in to Xiaohongshu in that Chrome profile, then bind its stable user ID and profile with xhs-ops account add.',
    'Run xhs-ops doctor to check the installed toolchain and bound account.',
  ];
  await saveJson(p.receipt, receipt);
  return output;
}
