#!/usr/bin/env node
// Store confidential provider JSON through otti, Octomerge's CLI; never print its contents.
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { open, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [input, ...extra] = process.argv.slice(2);
if (input === '--help' || input === '-h') {
  console.log('Usage: node scripts/store-manual-agent-config.mjs /protected/provider.json\nStores private JSON in BROWSER_MCP_TESTING_OPENCODE_CONFIG via otti. No inference or tests.');
  process.exit(0);
}
if (!input || extra.length) {
  console.error('Supply one path to a private JSON file, never JSON or credentials in arguments.');
  process.exit(1);
}
let directory;
try {
  const file = await open(resolve(input), constants.O_RDONLY | constants.O_NOFOLLOW);
  let source;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024 ||
        (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
      throw new Error('private-file-required');
    }
    source = await file.readFile('utf8');
  } finally { await file.close(); }
  const config = JSON.parse(source);
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = new Set(['$schema', 'provider', 'model', 'small_model', 'enabled_providers', 'disabled_providers']);
  if (!isObject(config) || Object.keys(config).some(key => !keys.has(key)) ||
      !isObject(config.provider) || !Object.keys(config.provider).length ||
      Object.values(config.provider).some(value => !isObject(value)) ||
      typeof config.model !== 'string' || !config.model.includes('/') ||
      (config.small_model !== undefined && typeof config.small_model !== 'string') ||
      ['enabled_providers', 'disabled_providers'].some(key => config[key] !== undefined &&
        (!Array.isArray(config[key]) || config[key].some(value => typeof value !== 'string')))) throw new Error('provider-config-required');
  // Encode apostrophes as JSON escapes for a literal single-quoted dotenv value.
  // Parsed JSON round-trips exactly, including arbitrary custom auth settings.
  const compact = JSON.stringify(config).replace(/'/g, '\\u0027');
  directory = await mkdtemp(join(tmpdir(), 'manual-agent-secret-'));
  await writeFile(join(directory, 'ownership.json'), JSON.stringify({
    session: process.env.OTTI_SESSION_ID, pid: process.pid, ownedPaths: [directory],
  }), { mode: 0o600, flag: 'wx' });
  const envFile = join(directory, 'config.env');
  await writeFile(envFile, `BROWSER_MCP_TESTING_OPENCODE_CONFIG='${compact}'\n`, { mode: 0o600, flag: 'wx' });
  // The Octomerge project the command runs in, else this repository's project.
  const project = process.env.OTTI_PROJECT_ID || 'browser-mcp';
  const cli = args => execFileSync('otti', ['-p', project, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
  cli(['set', 'envs', '--from-env-file', envFile]);
  const stored = JSON.parse(cli(['get', 'env', 'BROWSER_MCP_TESTING_OPENCODE_CONFIG']));
  if (JSON.stringify(stored) !== JSON.stringify(config)) throw new Error('verification-failed');
  console.log('Private OpenCode provider configuration stored via otti and verified. No values displayed.');
} catch {
  console.error('Configuration import failed; details suppressed. Check private file permissions, JSON shape and otti access. Storage may have succeeded if verification failed; inspect securely before retrying.');
  process.exitCode = 1;
} finally {
  if (directory) {
    try { await rm(directory, { recursive: true }); }
    catch { console.error(`Temporary secret cleanup failed. Remove only this owned directory after inspection: ${directory}`); process.exitCode = 1; }
  }
}
