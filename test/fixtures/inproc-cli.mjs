import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main as cliMain } from '../../src/cli.mjs';

const cliPath = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));

let lock = Promise.resolve();

export function spawnCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', v => { stdout += v; });
    child.stderr.on('data', v => { stderr += v; });
    child.on('error', reject);
    child.on('close', code => {
      let json;
      try { json = JSON.parse(stdout); } catch {}
      resolve({ code, stdout, stderr, json });
    });
  });
}

export function runCli(args, env = process.env) {
  const task = lock.then(async () => {
    const prevEnv = { ...process.env };
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const prevExit = process.exitCode;
    let stdout = '', stderr = '', code = 0;

    for (const k of Object.keys(process.env)) {
      if (!(k in env)) delete process.env[k];
    }
    Object.assign(process.env, env);
    process.exitCode = 0;
    process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
    process.stderr.write = (chunk) => { stderr += String(chunk); return true; };

    try {
      await cliMain(args);
      code = process.exitCode ? Number(process.exitCode) : 0;
    } catch (error) {
      stderr += `${JSON.stringify({ ok: false, error: error.message })}\n`;
      code = 1;
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      process.exitCode = prevExit;
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
    }
    let json;
    try { json = JSON.parse(stdout); } catch {}
    return { code, stdout, stderr, json };
  });
  lock = task.catch(() => {});
  return task;
}
