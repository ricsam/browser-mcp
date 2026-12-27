// Builds the command-line client (client/ → @ricsam/browser-mcp-client): one self-contained
// Node module, client/dist/main.js, with the tool catalog bundled and no runtime dependencies.
import { chmod, mkdir, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { ALIASES, buildCatalog, POSITIONALS } from '../client/src/commands'
import { GLOBAL_OPTION_NAMES, kebab } from '../client/src/args'

const root = path.resolve(import.meta.dir, '..')
const output = path.join(root, 'client/dist')

// The command table is written against the catalog: refuse a build that it no longer fits.
const BUILT_IN = ['help', 'tools', 'guide', 'login', 'logout', 'status', 'connections', 'call', 'upload']
const catalog = buildCatalog()
const problems: string[] = []
const argument = (tool: string, name: string) => Object.hasOwn(catalog.byTool.get(tool)?.tool.inputSchema.properties ?? {}, name)
for (const [tool, names] of Object.entries(POSITIONALS)) {
  if (!catalog.byTool.has(tool)) problems.push(`POSITIONALS names ${tool}, which the catalog does not have`)
  for (const name of names) if (!argument(tool, name)) problems.push(`POSITIONALS: ${tool} has no argument ${name}`)
}
for (const [alias, spec] of Object.entries(ALIASES)) {
  if (!catalog.byTool.has(spec.tool)) problems.push(`Alias ${alias} names ${spec.tool}, which the catalog does not have`)
  for (const name of [...(spec.positionals ?? []), ...Object.keys(spec.preset ?? {})]) if (!argument(spec.tool, name)) problems.push(`Alias ${alias}: ${spec.tool} has no argument ${name}`)
  if (catalog.commands.some(command => command.name === alias)) problems.push(`Alias ${alias} is also a tool command`)
}
for (const command of catalog.commands) {
  if (BUILT_IN.includes(command.name)) problems.push(`Tool command ${command.name} collides with a built-in command`)
  for (const name of Object.keys(command.tool.inputSchema.properties)) {
    if (GLOBAL_OPTION_NAMES.includes(kebab(name)) || name === 'tab') problems.push(`${command.tool.name} has an argument ${name}, which is also a global option of the client`)
  }
}
if (problems.length) throw new Error(`The client's command table does not fit the tool catalog:\n- ${problems.join('\n- ')}`)

await mkdir(output, { recursive: true })
const result = await Bun.build({ entrypoints: [path.join(root, 'client/src/main.ts')], outdir: output, target: 'node', format: 'esm', splitting: false, minify: false, sourcemap: 'none', naming: { entry: 'main.js' } })
if (!result.success) throw new AggregateError(result.logs, 'Client build failed')
for (const file of result.outputs) {
  const text = await file.text()
  const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']/gm), ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1]!)
  const foreign = specifiers.filter(specifier => !specifier.startsWith('node:'))
  if (foreign.length) throw new Error(`The client bundle must import only Node built-ins; it imports ${[...new Set(foreign)].join(', ')}`)
}
// Only remove our well-known generated bundle filenames; preserve unrelated files.
const generated = new Set(result.outputs.map(file => path.basename(file.path)))
for (const file of await readdir(output)) if (/^(main|chunk-[a-z0-9]+)\.js$/.test(file) && !generated.has(file)) await unlink(path.join(output, file))
await chmod(path.join(output, 'main.js'), 0o755)
console.log(`Built the command-line client (${catalog.commands.length} tool commands, no runtime dependencies)`)
