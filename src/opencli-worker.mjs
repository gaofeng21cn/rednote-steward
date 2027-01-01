#!/usr/bin/env node
// Persistent warm OpenCLI worker: loads @jackwener/opencli built-ins and bundled
// rednote-steward adapters once per worker lifetime, then executes serialized
// commands over Node IPC without repeated V8 boot or filesystem discovery scans.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configureOwnedTabRetention } from '../adapters/opencli/xiaohongshu/owned-tab.mjs';

const workerFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(workerFile), '..');
const registryPath = fileURLToPath(import.meta.resolve('@jackwener/opencli/registry'));
const runtime = path.dirname(registryPath);
const opencliRoot = path.resolve(runtime, '../..');
const builtins = path.join(opencliRoot, 'clis');
const adapters = path.join(root, 'adapters/opencli');
const moduleAt = name => import(pathToFileURL(path.join(runtime, name)).href);

const [
  { discoverClis },
  { createProgram },
  { installNodeNetwork },
  { rewriteBrowserArgv },
  { getRegistry },
] = await Promise.all([
  moduleAt('discovery.js'),
  moduleAt('cli.js'),
  moduleAt('node-network.js'),
  moduleAt('cli-argv-preprocess.js'),
  moduleAt('registry.js'),
]);

installNodeNetwork();
await discoverClis(builtins);
await discoverClis(adapters);

const PATCHABLE_ENV_KEYS = [
  'OPENCLI_PROFILE',
  'XHS_OPS_PROGRESS',
  'OPENCLI_BROWSER_COMMAND_TIMEOUT',
  'REDNOTE_STEWARD_KEEP_TAB',
  'OPENCLI_VERBOSE',
  'XHS_OPS_HOME',
  'XHS_OPS_STATE_ROOT',
  'OPL_PUB03_RUNTIME_ROOT',
  'XHS_OPS_FAILURE_SCREENSHOT',
  'XHS_OPS_FAILURE_SNAPSHOT_DIR',
];

function sendIpc(payload) {
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(payload); } catch {}
  }
}

function chunkToUtf8(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8');
  return Buffer.from(String(chunk ?? ''), typeof encoding === 'string' ? encoding : 'utf8').toString('utf8');
}

let activeChain = Promise.resolve();

async function executeOneRequest({ id, args = [], envPatch = {} }) {
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const origExit = process.exit;
  const origArgv = process.argv.slice();
  const savedEnv = {};
  for (const key of PATCHABLE_ENV_KEYS) {
    savedEnv[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
  }

  for (const [key, val] of Object.entries(envPatch || {})) {
    if (val === null || val === undefined) delete process.env[key];
    else process.env[key] = String(val);
  }

  process.stdout.write = (chunk, encoding, cb) => {
    const callback = typeof encoding === 'function' ? encoding : cb;
    sendIpc({ type: 'stdout', id, chunk: chunkToUtf8(chunk, encoding) });
    if (typeof callback === 'function') callback();
    return true;
  };
  process.stderr.write = (chunk, encoding, cb) => {
    const callback = typeof encoding === 'function' ? encoding : cb;
    sendIpc({ type: 'stderr', id, chunk: chunkToUtf8(chunk, encoding) });
    if (typeof callback === 'function') callback();
    return true;
  };
  process.exit = (code = 0) => {
    const err = new Error(`__OPENCLI_WORKER_EXIT__:${code}`);
    err.__workerExitCode = Number.isInteger(Number(code)) ? Number(code) : 0;
    throw err;
  };

  let exitCode = 0;
  try {
    const argv = rewriteBrowserArgv(Array.isArray(args) ? args.map(String) : []);
    let commandIndex = 0;
    while (argv[commandIndex]?.startsWith('-')) {
      const option = argv[commandIndex++];
      if (option === '--profile') commandIndex++;
    }
    configureOwnedTabRetention(argv, getRegistry().get(`${argv[commandIndex]}/${argv[commandIndex + 1]}`), process.env);
    process.argv = [process.execPath, workerFile, ...argv];
    process.exitCode = 0;

    const program = createProgram(builtins, adapters);
    await program.parseAsync(['node', 'opencli', ...argv]);
    exitCode = Number.isInteger(Number(process.exitCode)) ? Number(process.exitCode) : 0;
  } catch (err) {
    if (err && Object.prototype.hasOwnProperty.call(err, '__workerExitCode')) {
      exitCode = err.__workerExitCode;
    } else {
      const msg = err instanceof Error ? (err.stack || err.message) : String(err);
      sendIpc({ type: 'stderr', id, chunk: `${msg}\n` });
      exitCode = Number.isInteger(Number(process.exitCode)) && Number(process.exitCode) !== 0
        ? Number(process.exitCode)
        : 1;
    }
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    process.exit = origExit;
    process.argv = origArgv;
    process.exitCode = 0;
    for (const key of PATCHABLE_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }

  sendIpc({ type: 'done', id, exitCode });
}

process.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'shutdown') {
    process.disconnect?.();
    process.exit(0);
    return;
  }
  if (msg.type === 'exec') {
    activeChain = activeChain
      .then(() => executeOneRequest(msg))
      .catch(err => {
        sendIpc({ type: 'stderr', id: msg.id, chunk: `${err?.message || String(err)}\n` });
        sendIpc({ type: 'done', id: msg.id, exitCode: 1 });
      });
  }
});

process.on('disconnect', () => {
  process.exit(0);
});

sendIpc({ type: 'ready', pid: process.pid });
