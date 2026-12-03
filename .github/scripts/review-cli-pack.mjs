// Run after `cd cli && npm pack --dry-run --json > pack-review.json`.
// This is an explicit publication boundary, not a broad source glob.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const [reportPath = 'cli/pack-review.json', manifestPath = 'cli/package.json'] = process.argv.slice(2);
const p = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert.equal(p.name, '@ricsam/browser-mcp');
assert.equal(p.version, '0.3.30');
assert.equal(p.bin['browser-mcp'], 'dist/main.js');
assert.equal(p.engines.node, '>=22.14.0');
assert.equal(p.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''), 'https://github.com/ricsam/browser-mcp');
assert.deepEqual(p.files.map(name => name.replace(/\/$/, '')).sort(), ['dist', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'].sort());
assert.equal(p.dependencies['playwright-core'], '1.63.0');
assert.ok(!p.private);
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack']) assert.ok(!p.scripts?.[hook], `Lifecycle hook forbidden: ${hook}`);
for (const [name, version] of Object.entries(p.dependencies ?? {})) {
  assert.ok(['playwright-core', 'ws'].includes(name), `Unreviewed dependency: ${name}`);
  assert.match(version, /^\d+\.\d+\.\d+$/, `Dependency must be exact registry version: ${name}`);
}
const [pack] = JSON.parse(readFileSync(reportPath, 'utf8'));
assert.equal(pack.name, p.name);
assert.equal(pack.version, p.version);
const names = pack.files.map(f => f.path);
for (const name of ['package.json', 'dist/main.js', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) assert.ok(names.includes(name), `Missing ${name}`);
for (const file of pack.files) {
  assert.ok(/^(package\.json|README\.md|LICENSE|THIRD_PARTY_NOTICES\.md|dist\/[A-Za-z0-9_./-]+\.js)$/.test(file.path), `Unexpected public byte path: ${file.path}`);
  assert.ok(!file.path.split('/').includes('..'), 'Traversal');
  assert.ok((file.mode & 0o022) === 0, `Writable published file: ${file.path}`);
}
console.log(`Reviewed ${names.length} allowlisted files; inspect pack-review.json and notices before environment approval.`);
