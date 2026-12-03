/**
 * Regenerates the per-tool section of docs/mcp-tools.mdx from shared/browser-tools.ts.
 *   bun scripts/generate-tool-docs.ts          # rewrite the generated block
 *   bun scripts/generate-tool-docs.ts --check  # fail if the block is stale (used by tests)
 */
import { resolve } from 'node:path'
import { browserTools, isAppOnlyTool, type JsonSchema, type ToolDefinition } from '../shared/browser-tools'

const START = '{/* BEGIN GENERATED TOOL REFERENCE: bun scripts/generate-tool-docs.ts */}'
const END = '{/* END GENERATED TOOL REFERENCE */}'
const file = resolve(import.meta.dir, '../docs/mcp-tools.mdx')

function typeOf(schema: JsonSchema): string {
  if (Array.isArray(schema.anyOf)) return (schema.anyOf as JsonSchema[]).map(typeOf).filter(t => t !== 'null').join(' or ')
  const type = Array.isArray(schema.type) ? (schema.type as string[]).filter(t => t !== 'null').join('/') : String(schema.type ?? 'any')
  if (schema.enum) return (schema.enum as unknown[]).filter(v => v !== null).map(v => `\`${JSON.stringify(v)}\``).join(', ')
  if (type === 'array') {
    const items = schema.items as JsonSchema | undefined
    return `array of ${items ? (items.anyOf || items.allOf ? 'step objects' : typeOf(items)) : 'any'}`
  }
  if (type === 'object' && schema.properties) return `object {${Object.keys(schema.properties as object).join(', ')}}`
  return type
}
function bounds(schema: JsonSchema): string {
  const parts: string[] = []
  if (schema.minimum !== undefined || schema.maximum !== undefined) parts.push(`${schema.minimum ?? '…'}–${schema.maximum ?? '…'}`)
  if (schema.minItems !== undefined || schema.maxItems !== undefined) parts.push(`${schema.minItems ?? 0}–${schema.maxItems ?? '…'} items`)
  if (schema.maxLength !== undefined) parts.push(`≤ ${schema.maxLength} chars`)
  if (schema.pattern) parts.push(`pattern \`${schema.pattern}\``)
  const upload = (schema.items as JsonSchema | undefined)?.['x-r5d-upload']
  if (upload) parts.push('`x-r5d-upload`')
  return parts.join('; ')
}
export const escapeMdxText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('{', '&#123;').replaceAll('}', '&#125;')
const cell = (text: string) => escapeMdxText(text).replaceAll('|', '\\|').replaceAll('\n', ' ')

type StepBranch = { if: { properties: { action: { const: string } } }; then: { properties: { input: JsonSchema } } }
/** browser_batch steps: one if/then branch per action in the canonical step schema. */
function batchSteps(tool: ToolDefinition): string[] {
  const steps = tool.inputSchema.properties.steps as JsonSchema | undefined
  const branches = ((steps?.items as JsonSchema | undefined)?.allOf ?? []) as StepBranch[]
  if (!branches.length) return []
  const rows = branches.map(branch => {
    const action = branch.if.properties.action.const
    const input = branch.then.properties.input
    const properties = input.properties as Record<string, JsonSchema>
    const required = new Set((input.required as string[] | undefined) ?? [])
    const names = Object.keys(properties).map(name => `\`${name}\`${required.has(name) ? ' (required)' : ''}`).join(', ')
    const notes = action === 'sleep' ? [bounds(properties.ms!), properties.ms!.description as string].join('. ') : `As \`browser_${action}\`.`
    return `| \`${action}\` | ${cell(names)} | ${cell(notes)} |`
  })
  return ['', 'Each step names an `action` and its `input`: the arguments of that tool, without `tabId`, checked against that tool\'s schema.', '',
    '| `action` | `input` arguments | Notes |', '| --- | --- | --- |', ...rows]
}

function section(tool: ToolDefinition): string {
  const properties = tool.inputSchema.properties
  const required = new Set(tool.inputSchema.required ?? [])
  const rows = Object.entries(properties).map(([name, schema]) =>
    `| \`${name}\` | ${cell(typeOf(schema))} | ${required.has(name) ? 'yes' : 'no'} | ${cell([bounds(schema), (schema.description as string | undefined) ?? ''].filter(Boolean).join('. '))} |`)
  const hints = tool.annotations.readOnlyHint ? 'read-only' : `${tool.annotations.destructiveHint ? 'may be destructive' : 'not destructive'}${tool.annotations.idempotentHint ? ', idempotent' : ''}`
  const visibility = (tool._meta?.ui as { visibility?: string[] } | undefined)?.visibility
  const meta = [
    tool.op ? `native operation \`${tool.op}\`` : 'handled by the server',
    `annotations: ${hints} (hints only)`,
    ...(visibility ? [`\`_meta.ui.visibility\`: ${visibility.map(v => `\`${v}\``).join(', ')}`] : []),
    ...(isAppOnlyTool(tool) ? ['listed only to MCP Apps clients, callable by name'] : []),
    ...((tool._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri ? [`\`_meta.ui.resourceUri\`: \`${(tool._meta!.ui as { resourceUri: string }).resourceUri}\``] : []),
    ...(tool._meta?.['dev.r5d/lifecycle'] ? [`\`_meta["dev.r5d/lifecycle"]\`: \`${tool._meta['dev.r5d/lifecycle']}\``] : []),
  ].join(' · ')
  return [`### \`${tool.name}\``, '', `**${escapeMdxText(tool.title)}.** ${escapeMdxText(tool.description)}`, '', `<sub>${meta}</sub>`, '',
    ...(rows.length ? ['| Argument | Type | Required | Notes |', '| --- | --- | --- | --- |', ...rows] : ['No arguments.']), ...batchSteps(tool), ''].join('\n')
}

export function generatedBlock(): string {
  const tools = browserTools()
  return [START, '', ...tools.map(section), END].join('\n')
}

if (import.meta.main) {
  const current = await Bun.file(file).text()
  const start = current.indexOf(START), end = current.indexOf(END)
  if (start < 0 || end < 0) throw new Error('Generated markers are missing in docs/mcp-tools.mdx')
  const next = current.slice(0, start) + generatedBlock() + current.slice(end + END.length)
  if (process.argv.includes('--check')) {
    if (next !== current) { console.error('docs/mcp-tools.mdx is stale; run bun scripts/generate-tool-docs.ts'); process.exit(1) }
  } else await Bun.write(file, next)
}
