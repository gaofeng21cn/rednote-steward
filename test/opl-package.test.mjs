import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('OPL Package v2 declares RedNote entrypoints and required workspace contract', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'opl-package.json'), 'utf8'));
  assert.equal(manifest.schema_version, 'opl.package.v2');
  assert.equal(manifest.identity.id, 'rednote-steward');
  assert.equal(manifest.identity.version, pkg.version);
  assert.equal(manifest.identity.publisher, 'gaofeng21cn');
  assert.ok(Array.isArray(manifest.provides.module_ids) && manifest.provides.module_ids.includes('rednote.steward.v1'));
  assert.ok(Array.isArray(manifest.provides.skills) && manifest.provides.skills.some(s => s.id === 'rednote-steward'));
  assert.ok(manifest.provides.skills.some(s => s.id === 'xiaohongshu-repo-scout' && s.exposure === 'opt_in'));
  assert.ok(manifest.provides.contribution_handler?.argv?.length > 0);
});
