/**
 * Command-line parsing. Global options may appear anywhere before `--`; a tool command's
 * arguments are flags named after the tool's arguments (--tab-id or --tabId), positionals
 * (tabId first, see commands.ts) or one JSON object, and every value is read as the tool's
 * canonical input schema types it.
 */
import type { JsonSchema } from '../../shared/browser-tools'
import type { Command } from './commands'
import { UsageError } from './errors'

export type Options = {
  connection?: string
  mcpUrl?: string
  tokenFile?: string
  agentSession?: string
  output?: string
  saveDir?: string
  idempotencyKey?: string
  input?: string
  json?: boolean
  raw?: boolean
  help?: boolean
  version?: boolean
}

const VALUE_OPTIONS: Record<string, keyof Options> = {
  '--connection': 'connection', '-c': 'connection',
  '--mcp-url': 'mcpUrl',
  '--token-file': 'tokenFile',
  '--agent-session': 'agentSession',
  '--output': 'output', '-o': 'output',
  '--save-dir': 'saveDir',
  '--idempotency-key': 'idempotencyKey',
  '--input': 'input',
}
const FLAG_OPTIONS: Record<string, keyof Options> = { '--json': 'json', '--raw': 'raw', '--help': 'help', '-h': 'help', '--version': 'version' }
/** Global option names as tool flags would spell them: a tool argument with one of these names needs JSON input. */
export const GLOBAL_OPTION_NAMES = [...Object.keys(VALUE_OPTIONS), ...Object.keys(FLAG_OPTIONS)].filter(name => name.startsWith('--')).map(name => name.slice(2))

/** Split global options from the rest; the first remaining word is the command. */
export function parseGlobals(argv: string[]): { options: Options; command?: string; rest: string[] } {
  const options: Options = {}
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') { rest.push(...argv.slice(i)); break }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const name = eq > 0 ? token.slice(0, eq) : token
    if (Object.hasOwn(VALUE_OPTIONS, name)) {
      const value = eq > 0 ? token.slice(eq + 1) : argv[++i]
      if (value === undefined || (eq < 0 && value.startsWith('--'))) throw new UsageError(`${name} needs a value.`)
      ;(options as Record<string, unknown>)[VALUE_OPTIONS[name]!] = value
      continue
    }
    if (Object.hasOwn(FLAG_OPTIONS, name) && eq < 0) { (options as Record<string, unknown>)[FLAG_OPTIONS[name]!] = true; continue }
    rest.push(token)
  }
  const index = rest.findIndex(token => !token.startsWith('-') || token === '-' )
  if (index < 0 || rest[0] === '--') return { options, rest }
  // Only a leading word is the command; flags before it belong to the command.
  const command = rest[index]!
  return { options, command, rest: [...rest.slice(0, index), ...rest.slice(index + 1)] }
}

/** Kebab case to camelCase: tab-id → tabId; camelCase stays. */
export const camel = (name: string) => name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
export const kebab = (name: string) => name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)

/** JSON Schema types a node allows, through anyOf. */
export function schemaTypes(schema: JsonSchema | undefined): Set<string> {
  const types = new Set<string>()
  if (!schema) return types
  const type = schema.type
  if (typeof type === 'string') types.add(type)
  else if (Array.isArray(type)) for (const t of type) types.add(String(t))
  if (Array.isArray(schema.anyOf)) for (const member of schema.anyOf as JsonSchema[]) for (const t of schemaTypes(member)) types.add(t)
  if (!types.size && schema.properties) types.add('object')
  if (!types.size && Array.isArray(schema.enum)) for (const value of schema.enum as unknown[]) types.add(value === null ? 'null' : typeof value)
  return types
}

/** Flags whose value is optional: a bare --observe means {} (read the changed lines). */
const OPTIONAL_OBJECT = new Set(['observe', 'expectNavigation'])
export type ValueKind = 'boolean' | 'optional-object' | 'array' | 'value'
export function kindOf(name: string, schema: JsonSchema): ValueKind {
  if (OPTIONAL_OBJECT.has(name)) return 'optional-object'
  const types = schemaTypes(schema)
  types.delete('null')
  if (types.size === 1 && types.has('boolean')) return 'boolean'
  if (types.has('array') && !types.has('string')) return 'array'
  return 'value'
}

function objectMember(schema: JsonSchema): JsonSchema | undefined {
  if (schemaTypes({ type: schema.type } as JsonSchema).has('object') || schema.properties) return schema
  if (Array.isArray(schema.anyOf)) return (schema.anyOf as JsonSchema[]).find(member => schemaTypes(member).has('object'))
  return undefined
}

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/

function parseJson(raw: string, label: string, expected: 'object' | 'array'): unknown {
  let value: unknown
  try { value = JSON.parse(raw) } catch (error) { throw new UsageError(`${label} must be valid JSON${expected === 'object' ? ', such as \'{"text":"Save"}\'' : ', such as \'["a","b"]\''}: ${(error as Error).message}`) }
  if (expected === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new UsageError(`${label} must be a JSON object.`)
  if (expected === 'array' && !Array.isArray(value)) throw new UsageError(`${label} must be a JSON array.`)
  return value
}

function parseObject(schema: JsonSchema, raw: string, label: string): unknown {
  if (raw.trimStart().startsWith('{')) return parseJson(raw, label, 'object')
  const member = objectMember(schema)
  const properties = (member?.properties ?? {}) as Record<string, JsonSchema>
  const required = Array.isArray(member?.required) ? member!.required as string[] : []
  // x,y or x,y,width,height for objects of required numbers (from, to, crop).
  if (required.length >= 2 && required.every(key => schemaTypes(properties[key]).has('number') || schemaTypes(properties[key]).has('integer'))) {
    const parts = raw.split(',')
    if (parts.length === required.length && parts.every(part => NUMBER.test(part.trim()))) return Object.fromEntries(required.map((key, index) => [key, Number(parts[index])]))
    throw new UsageError(`${label} takes ${required.join(',')} (numbers separated by commas) or a JSON object.`)
  }
  // key=value for an object of one field: text=Save, role=button, selector=#id, networkQuietMs=500.
  const match = /^([A-Za-z][A-Za-z0-9]*)=([\s\S]*)$/.exec(raw)
  if (match && Object.hasOwn(properties, match[1]!)) return { [match[1]!]: coerce(properties[match[1]!]!, match[2]!, `${label} ${match[1]}`) }
  const keys = Object.keys(properties)
  throw new UsageError(`${label} takes a JSON object${keys.length ? `, or one of its fields as key=value (${keys.slice(0, 6).map(key => `${key}=…`).join(', ')}${keys.length > 6 ? ', …' : ''})` : ''}; got ${JSON.stringify(raw)}.`)
}

/** A string from the command line as the value the schema describes. */
export function coerce(schema: JsonSchema, raw: string, label: string): unknown {
  const types = schemaTypes(schema)
  if (raw === 'null' && types.has('null')) return null
  const enumValues = Array.isArray(schema.enum) ? (schema.enum as unknown[]).filter(value => value !== null) : undefined
  if (types.has('integer') || types.has('number')) {
    if (NUMBER.test(raw)) {
      const value = Number(raw)
      if (!types.has('number') && !Number.isInteger(value)) throw new UsageError(`${label} takes a whole number; got ${raw}.`)
      if (enumValues && !enumValues.includes(value)) throw new UsageError(`${label} takes ${enumValues.join(' or ')}; got ${raw}.`)
      return value
    }
    if (!types.has('string')) throw new UsageError(`${label} takes a number; got ${JSON.stringify(raw)}.`)
  }
  if (types.has('string')) {
    if (enumValues?.every(value => typeof value === 'string') && !enumValues.includes(raw)) throw new UsageError(`${label} takes ${enumValues.map(value => JSON.stringify(value)).join(', ')}; got ${JSON.stringify(raw)}.`)
    return raw
  }
  if (types.has('boolean') && !types.has('object')) {
    if (raw === 'true' || raw === 'false') return raw === 'true'
    throw new UsageError(`${label} takes true or false; got ${JSON.stringify(raw)}.`)
  }
  if (types.has('object')) return parseObject(schema, raw, label)
  if (types.has('array')) return parseJson(raw, label, 'array')
  return raw
}

function optionalObject(name: string, schema: JsonSchema, raw: string, label: string): unknown {
  if (name === 'observe') {
    if (raw === 'false') return false
    if (raw === 'true' || raw === '') return {}
    if (raw === 'full' || raw === 'summary') return { mode: raw }
  } else if (raw === '' || raw === 'true') return {}
  if (raw.trimStart().startsWith('{')) return parseJson(raw, label, 'object')
  if (name === 'expectNavigation') return { url: raw }
  throw new UsageError(`${label} takes ${name === 'observe' ? 'full, summary, false or a JSON object (bare --observe reads the changed lines)' : 'a JSON object or a URL glob'}; got ${JSON.stringify(raw)}.`)
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1))
      previous = current
    }
  }
  return row[b.length]!
}
export function closest(word: string, candidates: string[]): string | undefined {
  let best: string | undefined, score = Infinity
  for (const candidate of candidates) {
    const d = distance(word.toLowerCase(), candidate.toLowerCase())
    if (d < score) { best = candidate; score = d }
  }
  return score <= Math.max(2, Math.floor(word.length / 3)) ? best : undefined
}

/**
 * Arguments of a tool command. Precedence, lowest first: base (--input), a JSON object
 * positional, positionals, flags; an alias's preset must not be contradicted.
 */
export function parseToolArgs(command: Command, tokens: string[], base: Record<string, unknown> = {}): Record<string, unknown> {
  const properties = command.tool.inputSchema.properties
  const flags: Record<string, unknown> = {}
  const repeated = new Set<string>()
  const positionals: string[] = []
  const flagName = (name: string) => `--${kebab(name)}`
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token === '--') { positionals.push(...tokens.slice(i + 1)); break }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token.length > 1 && !NUMBER.test(token)) throw new UsageError(`Unknown option ${token}. A value that starts with - goes after --, as in: browser-mcp-client ${command.name} ... -- ${token}. Run browser-mcp-client help ${command.name}.`)
      positionals.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const written = eq > 0 ? token.slice(2, eq) : token.slice(2)
    const inline = eq > 0 ? token.slice(eq + 1) : undefined
    let name = written === 'tab' ? 'tabId' : camel(written)
    let negated = false
    if (!Object.hasOwn(properties, name) && name.startsWith('no') && written.startsWith('no-')) {
      const positive = camel(written.slice(3))
      if (Object.hasOwn(properties, positive) && kindOf(positive, properties[positive]!) === 'boolean') { name = positive; negated = true }
    }
    if (!Object.hasOwn(properties, name)) {
      const names = Object.keys(properties).map(kebab)
      const suggestion = closest(kebab(name), names)
      throw new UsageError(`${command.name} has no option --${written}.${suggestion ? ` Did you mean --${suggestion}?` : ''} ${names.length ? `Its options: ${names.map(n => `--${n}`).join(', ')}.` : 'It takes no arguments.'} Pass arguments it does not list as JSON: '{"name": value}'.`)
    }
    const schema = properties[name]!
    const label = flagName(name)
    const kind = kindOf(name, schema)
    if (kind === 'boolean') {
      if (negated && inline !== undefined) throw new UsageError(`--no-${kebab(name)} takes no value.`)
      flags[name] = negated ? false : inline === undefined ? true : coerce(schema, inline, label)
      continue
    }
    if (kind === 'optional-object') {
      if (inline !== undefined) flags[name] = optionalObject(name, schema, inline, label)
      else if (tokens[i + 1]?.trimStart().startsWith('{')) flags[name] = optionalObject(name, schema, tokens[++i]!, label)
      else flags[name] = optionalObject(name, schema, '', label)
      continue
    }
    const raw = inline ?? tokens[++i]
    if (raw === undefined) throw new UsageError(`${label} needs a value.`)
    if (kind === 'array') {
      if (raw.trimStart().startsWith('[')) { flags[name] = parseJson(raw, label, 'array'); repeated.delete(name); continue }
      const item = coerce((schema.items as JsonSchema | undefined) ?? {}, raw, label)
      flags[name] = repeated.has(name) ? [...(flags[name] as unknown[]), item] : [item]
      repeated.add(name)
      continue
    }
    flags[name] = coerce(schema, raw, label)
  }

  const args: Record<string, unknown> = { ...base }
  const words = [...positionals]
  // One JSON object as the first positional holds arguments: tool '{"tabId":"..."}'. Later words are values, such as text to type.
  if (words[0]?.trimStart().startsWith('{') && words[0].trimEnd().endsWith('}')) Object.assign(args, parseJson(words.shift()!, 'A JSON argument', 'object') as Record<string, unknown>)
  const slots = command.positionals
  let slot = 0
  for (let i = 0; i < words.length; i++) {
    const name = slots[slot]
    if (!name) {
      const usage = slots.length ? `${command.name} takes ${slots.map(n => `<${n}>`).join(' ')} as positional arguments` : `${command.name} takes no positional arguments`
      throw new UsageError(`Unexpected argument ${JSON.stringify(words[i])}: ${usage}; give the others as options (browser-mcp-client help ${command.name}).`)
    }
    const schema = properties[name]!
    if (kindOf(name, schema) === 'array') {
      args[name] = words.slice(i).map(word => coerce((schema.items as JsonSchema | undefined) ?? {}, word, `<${name}>`))
      break
    }
    args[name] = coerce(schema, words[i]!, `<${name}>`)
    slot++
  }
  Object.assign(args, flags)
  for (const [key, value] of Object.entries(command.preset ?? {})) {
    if (args[key] !== undefined && args[key] !== value) throw new UsageError(`${command.name} sets ${key} to ${JSON.stringify(value)}; use ${command.aliasOf} for another ${key}.`)
    args[key] = value
  }
  return args
}

/** Required arguments a call lacks, for a usage message before anything is sent. */
export function missingRequired(command: Command, args: Record<string, unknown>): string[] {
  return (command.tool.inputSchema.required ?? []).filter(name => args[name] === undefined || args[name] === null)
}
