#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePackOutput } from './lib/npm-pack-output.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packOutput = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}));
const expectedName = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
const pack = parsePackOutput(packOutput, expectedName);
const allowed = /^(src\/|adapters\/|skills\/|examples\/|scripts\/|docs\/|assets\/|compliance_packs\/|install\.sh$|release-manifest\.json$|release-automation\.json$|package\.json$|opl-package\.json$|README(?:\.zh-CN|\.en)?\.md$|SECURITY\.md$|AGENTS\.md$|LICENSE$|NOTICE$)/;
const privateFile = /(?:^|\/)(?:\.state|receipts|workers|cookies|accounts\.json|browser-profiles\.json|\.env(?:\..*)?)(?:\/|$)|\.(?:sqlite(?:-[\w]+)?|db|log)$/i;
const localPath = /\/(?:Users|home)\/[a-zA-Z][\w.-]+\//;
const credential = /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
const errors = [];
const packageManifest = JSON.parse(fs.readFileSync(path.join(root, 'opl-package.json'), 'utf8'));
if (packageManifest.schema_version !== 'opl.package.v2') errors.push('opl-package.json must use opl.package.v2.');
if (packageManifest.identity?.id !== expectedName || packageManifest.identity?.version !== pack.version) {
  errors.push('OPL Package identity must match package.json.');
}
if (packageManifest.identity?.publisher !== 'gaofeng21cn') errors.push('OPL Package publisher must be gaofeng21cn.');
const views = packageManifest.ui?.declarative?.views ?? [];
const expectedViews = ['tasks', 'review', 'media', 'catalog', 'history', 'recovery'].map((name) => `rednote.steward.${name}`);
const declaredViewIds = new Set(views.map((view) => view.id));
if (!expectedViews.every((id) => declaredViewIds.has(id))) {
  errors.push('OPL Package must declare all required RedNote Steward views.');
}
for (const view of views) {
  if (view.slot === 'settings.section' && !['models', 'resources', 'workspace', 'capabilities', 'services', 'preferences'].includes(view.settings_destination)) {
    errors.push(`View ${view.id} must declare a valid settings_destination.`);
  }
}
if (packageManifest.provides?.mcp_servers?.[0]?.id !== 'rednote-steward'
  || packageManifest.provides.mcp_servers[0].command !== 'node'
  || JSON.stringify(packageManifest.provides.mcp_servers[0].args) !== JSON.stringify(['./scripts/run-plugin.mjs', 'mcp'])) {
  errors.push('OPL Package must declare the RedNote Steward stdio MCP server.');
}
for (const file of pack.files) {
  if (!allowed.test(file.path) || privateFile.test(file.path)) errors.push(`Unexpected package entry: ${file.path}`);
}
function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['.git', 'node_modules'].includes(entry.name)) continue;
    const absolute = path.join(dir, entry.name);
    const relative = path.relative(root, absolute);
    if (entry.isSymbolicLink()) { errors.push(`Source symlink requires review: ${relative}`); continue; }
    if (entry.isDirectory()) { visit(absolute); continue; }
    if (entry.name.endsWith('.tgz')) continue;
    if (privateFile.test(relative)) errors.push(`Private runtime file in source: ${relative}`);
    const bytes = fs.readFileSync(absolute);
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8');
    if (localPath.test(text)) errors.push(`Personal home path in source: ${relative}`);
    if (credential.test(text)) errors.push(`Credential-shaped value in source: ${relative}`);
  }
}
visit(root);
for (const required of ['src/cli.mjs', 'src/mcp.mjs', 'src/opencli-runner.mjs', 'install.sh',
  'LICENSE', 'NOTICE', 'skills/rednote-steward/SKILL.md', 'opl-package.json',
  'src/app-contribution.mjs', 'scripts/run-plugin.mjs']) {
  if (!pack.files.some((file) => file.path === required)) errors.push(`Missing package entry: ${required}`);
}
if (errors.length) {
  process.stderr.write(errors.join('\n') + '\n');
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ ok: true, name: pack.name, version: pack.version,
    files: pack.files.length, unpackedSize: pack.unpackedSize }) + '\n');
}
