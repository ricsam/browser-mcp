#!/usr/bin/env node
// Configuration + interactive launcher only. No prompts, assertions or test runner.
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CONFIG_ENV = 'BROWSER_MCP_TESTING_OPENCODE_CONFIG';
const help = `Usage: node scripts/manual-agent.mjs [--r5d] [--provider-only] [--configure-only]

Launch an interactive OpenCode session for manual Browser MCP testing.
--r5d             Load missing private configuration from this project's env secrets.
--provider-only   Configure the model without a browser connection (not an E2E check).
--configure-only  Validate private config and write provider-free controls; no agent.

Required environment:
  BROWSER_MCP_TESTING_OPENCODE_CONFIG (private OpenCode provider/model JSON)
Required browser environment (unless --provider-only):
  BROWSER_MCP_TESTING_MCP_URL, BROWSER_MCP_TESTING_MCP_TOKEN
Optional: OPENCODE_BIN (installed executable), BROWSER_MCP_TESTING_STATE_DIR (parent).
Never put configuration or credentials in arguments. Read docs/manual-testing.md.
`;
const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) { console.log(help); process.exit(0); }
for (const arg of args) if (!['--r5d', '--provider-only', '--configure-only'].includes(arg)) {
  console.error('Unknown option. Use --help.'); process.exit(1);
}

// Only our fixed messages may reach the terminal. Parser/OS/SDK errors can
// contain private JSON, URLs, header names or credential values.
class SetupError extends Error {}
function loadSecret(name) {
  if (process.env[name]) return process.env[name];
  if (args.has('--r5d')) {
    try {
      // The Octomerge project the command runs in, else this repository's project.
      return execFileSync('otti', ['-p', process.env.OTTI_PROJECT_ID || 'browser-mcp', 'get', 'env', name], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
      }).trim();
    } catch { /* Do not print subprocess output or the private variable name. */ }
  }
  throw new SetupError('Private agent configuration or a referenced secret is missing. See docs/manual-testing.md.');
}
function required(name) {
  const value = process.env[name];
  if (!value || /[\r\n\0]/.test(value)) throw new SetupError('Missing or invalid browser connection environment. See docs/manual-testing.md.');
  return value;
}
function browserURL() {
  let parsed;
  try { parsed = new URL(required('BROWSER_MCP_TESTING_MCP_URL')); }
  catch { throw new SetupError('Invalid browser connection URL.'); }
  const local = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !local) || parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new SetupError('Browser connection requires HTTPS (or loopback HTTP), without credentials/query/fragment.');
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function privateProviderConfig() {
  let config;
  try { config = JSON.parse(loadSecret(CONFIG_ENV)); }
  catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError('Private OpenCode configuration must be valid JSON; content suppressed.');
  }
  const allowed = new Set(['$schema', 'provider', 'model', 'small_model', 'enabled_providers', 'disabled_providers']);
  if (!object(config) || Object.keys(config).some(key => !allowed.has(key)) ||
      !object(config.provider) || !Object.keys(config.provider).length ||
      Object.values(config.provider).some(value => !object(value)) ||
      typeof config.model !== 'string' || !config.model.includes('/') ||
      (config.small_model !== undefined && typeof config.small_model !== 'string') ||
      ['enabled_providers', 'disabled_providers'].some(key => config[key] !== undefined &&
        (!Array.isArray(config[key]) || config[key].some(value => typeof value !== 'string')))) {
    throw new SetupError('Private JSON must contain provider/model settings only. See docs/manual-testing.md for the supported fields.');
  }
  // Resolve only explicit env references. Never evaluate shell commands or read
  // arbitrary files from config. Literal credentials may also live in the secret.
  const secrets = new Map();
  const expand = value => {
    if (typeof value === 'string') {
      if (value.includes('{file:')) throw new SetupError('Use project secrets or env references, not file interpolation in private provider configuration.');
      return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
        if (!secrets.has(name)) secrets.set(name, loadSecret(name));
        return secrets.get(name);
      });
    }
    if (Array.isArray(value)) return value.map(expand);
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
    return value;
  };
  const expanded = expand(config);
  // OpenCode performs interpolation again. Check the complete expanded JSON,
  // including object keys and substituted secrets, before handing it over.
  if (/\{(?:file|env):/.test(JSON.stringify(expanded)))
    throw new SetupError('Private configuration contains unresolved interpolation; use literal values or direct env references only.');
  return {
    provider: expanded.provider, model: expanded.model,
    small_model: expanded.small_model ?? expanded.model,
    enabled_providers: expanded.enabled_providers ?? Object.keys(expanded.provider),
    ...(expanded.disabled_providers ? { disabled_providers: expanded.disabled_providers } : {}),
  };
}
async function main() {
  const provider = privateProviderConfig();
  const browserEnabled = !args.has('--provider-only');
  if (browserEnabled) { browserURL(); required('BROWSER_MCP_TESTING_MCP_TOKEN'); }
  // This file is safe to write: upstream configuration stays exclusively in the
  // child environment. Private settings cannot override manual review controls.
  const controls = {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false, share: 'disabled', snapshot: false,
    permission: { '*': 'deny', 'browser_mcp_*': 'ask' },
    mcp: browserEnabled ? {
      browser_mcp: {
        type: 'remote', url: '{env:BROWSER_MCP_TESTING_MCP_URL}', oauth: false,
        headers: { Authorization: 'Bearer {env:BROWSER_MCP_TESTING_MCP_TOKEN}' },
        // Runtime permits 45s plus 5s broker grace; leave delivery/HTTP headroom.
        // A client-side timeout is not confirmation of browser cancellation.
        enabled: true, timeout: 60000,
      },
    } : {},
  };
  const parent = resolve(process.env.BROWSER_MCP_TESTING_STATE_DIR || tmpdir());
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(parent, 'browser-mcp-manual-'));
  const configPath = join(directory, 'opencode.json');
  await writeFile(configPath, JSON.stringify(controls, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await writeFile(join(directory, 'ownership.json'), JSON.stringify({
    createdAt: new Date().toISOString(), pid: process.pid, session: process.env.OTTI_SESSION_ID,
    purpose: 'operator-driven manual testing', ownedPaths: [directory],
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(`Private manual session: ${directory}`);
  console.log(`Private provider configuration loaded. Browser MCP: ${browserEnabled ? 'configured' : 'disabled (provider only)'}.`);
  console.log('No tests have run. Retain evidence privately; clean only this exact directory after all processes stop.');
  if (args.has('--configure-only')) {
    console.log('Only provider-free controls were written. Re-run without --configure-only to launch a fresh session.');
    return;
  }
  if (!process.stdin.isTTY) throw new SetupError('An interactive terminal is required. This is not an unattended test runner.');
  const env = {};
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'TMPDIR',
    ...(browserEnabled ? ['BROWSER_MCP_TESTING_MCP_URL', 'BROWSER_MCP_TESTING_MCP_TOKEN'] : [])]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  for (const [name, child] of Object.entries({ XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CACHE_HOME: 'cache' })) {
    env[name] = join(directory, child); await mkdir(env[name], { mode: 0o700 });
  }
  env.OPENCODE_CONFIG = configPath;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...provider, ...controls });
  const child = spawn(process.env.OPENCODE_BIN || 'opencode', ['--pure', '--mini'], { cwd: directory, env, stdio: 'inherit' });
  await new Promise((resolveDone, reject) => {
    child.once('error', () => reject(new SetupError('OpenCode could not start. Install it or set OPENCODE_BIN.')));
    child.once('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); resolveDone(); });
  });
}
main().catch(error => {
  console.error(error instanceof SetupError ? error.message : 'Manual agent setup failed; details suppressed to protect private configuration.');
  process.exitCode = 1;
});
