// Run after `cd client && npm pack --dry-run --json > pack-review.json`.
// This is an explicit publication boundary, not a broad source glob: the client is one
// self-contained module with no dependencies.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const [reportPath = 'client/pack-review.json', manifestPath = 'client/package.json'] = process.argv.slice(2);
const p = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert.equal(p.name, '@ricsam/browser-mcp-client');
assert.equal(p.version, '0.3.30');
assert.deepEqual(p.bin, { 'browser-mcp-client': 'dist/main.js' });
assert.equal(p.engines.node, '>=22.14.0');
assert.equal(p.license, 'MIT');
assert.equal(p.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''), 'https://github.com/ricsam/browser-mcp');
assert.deepEqual(p.files.map(name => name.replace(/\/$/, '')).sort(), ['dist', 'README.md', 'LICENSE'].sort());
assert.ok(!p.private);
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies'])
  assert.ok(!p[field] || Object.keys(p[field]).length === 0, `The client has no runtime dependencies: unexpected ${field}`);
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack']) assert.ok(!p.scripts?.[hook], `Lifecycle hook forbidden: ${hook}`);
const [pack] = JSON.parse(readFileSync(reportPath, 'utf8'));
assert.equal(pack.name, p.name);
assert.equal(pack.version, p.version);
const names = pack.files.map(f => f.path).sort();
assert.deepEqual(names, ['LICENSE', 'README.md', 'dist/main.js', 'package.json'], `Unexpected public byte paths: ${names.join(', ')}`);
for (const file of pack.files) assert.ok((file.mode & 0o022) === 0, `Writable published file: ${file.path}`);
assert.ok((pack.files.find(f => f.path === 'dist/main.js').mode & 0o111) !== 0, 'dist/main.js must be executable');
console.log(`Reviewed ${names.length} allowlisted files; inspect pack-review.json before environment approval.`);
