// Releases are unified: the server image, the native CLI package, the command-line
// client package and the Helm chart ship one version. This checks every place a
// release declares it against the expected version (the release tag's, or
// package.json's when none is given) and exits non-zero on any disagreement (!587).
// The server, CLI and client versions are read through the modules their builds
// inline, not from a copy.
//
//   bun scripts/check-release-versions.ts [X.Y.Z]
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SERVER_VERSION } from '../backend/version'
import { CLI_VERSION } from '../cli/src/version'
import { CLIENT_VERSION } from '../client/src/version'

const root = resolve(import.meta.dir, '..')
const text = (file: string) => readFileSync(resolve(root, file), 'utf8')
const json = (file: string) => JSON.parse(text(file)) as Record<string, any>
const chart = text('charts/browser-mcp/Chart.yaml')
const chartField = (name: string) => new RegExp(`^${name}:[ \\t]*"?([^"\\s]+)"?[ \\t]*$`, 'm').exec(chart)?.[1]
const lock = json('cli/package-lock.json')
const clientLock = json('client/package-lock.json')

const declared: [string, unknown][] = [
  ['package.json version', json('package.json').version],
  ['server serverInfo.version (backend/version.ts)', SERVER_VERSION],
  ['cli/package.json version', json('cli/package.json').version],
  ['cli/package-lock.json version', lock.version],
  ['cli/package-lock.json packages[""].version', lock.packages?.['']?.version],
  ['CLI --version and runtime version (cli/src/version.ts)', CLI_VERSION],
  ['client/package.json version', json('client/package.json').version],
  ['client/package-lock.json version', clientLock.version],
  ['client/package-lock.json packages[""].version', clientLock.packages?.['']?.version],
  ['client --version and clientInfo (client/src/version.ts)', CLIENT_VERSION],
  ['charts/browser-mcp/Chart.yaml version', chartField('version')],
  ['charts/browser-mcp/Chart.yaml appVersion', chartField('appVersion')],
]

const expected = process.argv[2] ?? json('package.json').version
if (typeof expected !== 'string' || !/^\d+\.\d+\.\d+$/.test(expected)) {
  console.error(`Expected a stable X.Y.Z version, got ${JSON.stringify(expected)}.`)
  process.exit(1)
}
for (const [name, value] of declared) console.log(`${value === expected ? 'ok      ' : 'MISMATCH'} ${name}: ${JSON.stringify(value ?? null)}`)
const mismatched = declared.filter(([, value]) => value !== expected)
if (mismatched.length) {
  console.error(`${mismatched.length} of ${declared.length} versions are not ${expected}; bump them together before releasing.`)
  process.exit(1)
}
console.log(`All ${declared.length} release versions are ${expected}.`)
