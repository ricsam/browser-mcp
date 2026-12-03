/**
 * Canonical schema check of a tool's arguments, with one short message that names the argument
 * and the shape it takes (Threadline !733). The semantic preflight (shared/browser-input.ts) runs
 * first and words the common mistakes; this check catches what is left, for whatever canonical
 * schema rejects the input: AJV's errors are reduced to the branch of each anyOf that the
 * arguments were meant for, phrased per argument, and capped in length. Optional arguments sent
 * as null count as omitted, as the preflight and the descriptions say (Threadline !787).
 */
import { Ajv } from '@modelcontextprotocol/server/validators/ajv'
import { argumentHint, batchActionProblem, browserInputFields, isBrowserInputAction, locatorStringProblem } from '../shared/browser-input'
import type { JsonSchema, ToolDefinition } from '../shared/browser-tools'

type SchemaError = { keyword: string; instancePath: string; schemaPath: string; params: Record<string, unknown>; message?: string }
export type ArgumentCheck = (args: unknown) => { valid: boolean; errorMessage?: string }

const MAX_MESSAGE_CHARS = 500
const MAX_SENTENCES = 3
let engine: InstanceType<typeof Ajv> | undefined

export function argumentValidator(tool: ToolDefinition): ArgumentCheck {
  // The MCP SDK's default engine options; draft-07 and 2020-12 agree on every keyword the catalog uses.
  engine ??= new Ajv({ strict: false, allErrors: true, validateSchema: false })
  const check = engine.compile(tool.inputSchema)
  const action = tool.name.replace(/^browser_/, '')
  const required = new Set(tool.inputSchema.required ?? [])
  return args => {
    const checked = withoutNullOptionals(args, required, action === 'batch')
    return check(checked)
      ? { valid: true }
      : { valid: false, errorMessage: describeSchemaErrors(action, tool.inputSchema, checked, (check.errors ?? []) as SchemaError[]) }
  }
}

/**
 * Arguments with the optional ones sent as null left out, at the top level and in each batch
 * step's input (!787), so the canonical schemas keep their plain types. A required argument
 * sent as null stays, for the checks to name it.
 */
function withoutNullOptionals(args: unknown, required: ReadonlySet<string>, batch: boolean): unknown {
  const drop = (value: unknown, keep: ReadonlySet<string>) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([key, item]) => item !== null || keep.has(key)))
    : value
  const output = drop(args, required) as Record<string, unknown>
  if (!batch || !output || typeof output !== 'object' || !Array.isArray(output.steps)) return output
  return {
    ...output,
    steps: output.steps.map(step => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step
      const { action, input } = step as { action?: unknown; input?: unknown }
      const keep = new Set(typeof action === 'string' && isBrowserInputAction(action) ? browserInputFields[action].required : action === 'sleep' ? ['ms'] : [])
      return { ...step, input: drop(input, keep) }
    }),
  }
}

export function describeSchemaErrors(action: string, schema: JsonSchema, args: unknown, errors: SchemaError[]): string {
  // An if/then (a batch step's input, checked against its action's schema) reports its own
  // summary besides the errors of its then branch: those name the argument.
  const relevant = errors.filter(error => error.keyword !== 'if')
  const sentences = [...new Set(chooseBranches(relevant.length ? relevant : errors).map(error => describe(action, schema, args, error)))]
  const message = sentences.slice(0, MAX_SENTENCES).join(' ') + (sentences.length > MAX_SENTENCES ? ` ${sentences.length - MAX_SENTENCES} more problems.` : '')
  if (!message) return 'The arguments do not match the tool\'s input schema.'
  return message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS - 1)}…` : message
}

const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`)
const childOf = (path: string, parent: string) => path.startsWith(`${parent}/`) && !path.slice(parent.length + 1).includes('/')
/** An enum of one value (or a const) on a direct property: a branch's discriminator, such as a batch step's action. */
const discriminator = (error: SchemaError, at: string) =>
  childOf(error.instancePath, at) && (error.keyword === 'const' || (error.keyword === 'enum' && Array.isArray(error.params.allowedValues) && error.params.allowedValues.length === 1))

/** Keep, for every failed anyOf, only the errors of the branch the value was meant for, outermost first. */
function chooseBranches(errors: SchemaError[]): SchemaError[] {
  let remaining = errors
  for (;;) {
    const summary = remaining.filter(error => error.keyword === 'anyOf' || error.keyword === 'oneOf').sort((a, b) => a.schemaPath.length - b.schemaPath.length)[0]
    if (!summary) return remaining
    const prefix = `${summary.schemaPath}/`
    const inside = (error: SchemaError) => error !== summary && error.schemaPath.startsWith(prefix) && within(error.instancePath, summary.instancePath)
    const branches = new Map<string, SchemaError[]>()
    for (const error of remaining.filter(inside)) {
      const branch = error.schemaPath.slice(prefix.length).split('/')[0]!
      branches.set(branch, [...(branches.get(branch) ?? []), error])
    }
    remaining = [...remaining.filter(error => error !== summary && !inside(error)), ...pickBranch(summary, [...branches.values()])]
  }
}

function pickBranch(summary: SchemaError, branches: SchemaError[][]): SchemaError[] {
  // Never hand the anyOf back unchanged: chooseBranches would pick it again.
  if (!branches.length) return [{ ...summary, keyword: 'unmatched' }]
  const at = summary.instancePath
  const matching = branches.filter(errors => !errors.some(error => discriminator(error, at)))
  if (!matching.length) {
    // No branch's discriminator fits: name it and the values it takes.
    const mismatches = branches.flatMap(errors => errors.filter(error => discriminator(error, at)))
    const values = [...new Set(mismatches.flatMap(error => error.keyword === 'const' ? [error.params.allowedValue] : (error.params.allowedValues as unknown[])))]
    return [{ ...mismatches[0]!, keyword: 'enum', params: { allowedValues: values } }]
  }
  const wrongType = (errors: SchemaError[]) => errors.some(error => error.keyword === 'type' && error.instancePath === at)
  const typesOf = (list: SchemaError[][]) => [...new Set(list.flatMap(errors => errors.filter(error => error.keyword === 'type' && error.instancePath === at).flatMap(error => String(error.params.type).split(','))))]
  const typed = matching.filter(errors => !wrongType(errors))
  // The value has none of the branches' types.
  if (!typed.length) return [{ ...summary, keyword: 'type', params: { type: typesOf(matching).join(',') } }]
  // The right type but not an allowed value, such as observe: true for false or an object: name every shape.
  if (typed.length < matching.length && typed.every(errors => errors.every(error => error.instancePath === at && (error.keyword === 'enum' || error.keyword === 'const'))))
    return [{ ...summary, keyword: 'shapes', params: { values: typed.flatMap(errors => errors.flatMap(error => error.keyword === 'const' ? [error.params.allowedValue] : (error.params.allowedValues as unknown[]))), types: typesOf(matching.filter(wrongType)) } }]
  // Every branch lacks a property of its own, as a locator without a strategy does: name them all.
  if (typed.every(errors => errors.length === 1 && errors[0]!.keyword === 'required' && errors[0]!.instancePath === at))
    return [{ ...summary, keyword: 'requiredOne', params: { properties: [...new Set(typed.map(errors => String(errors[0]!.params.missingProperty)))] } }]
  const fewest = Math.min(...typed.map(errors => errors.length))
  const best = typed.filter(errors => errors.length === fewest)
  // Branches that fail only because another branch's property is set: those properties exclude each other.
  if (best.length > 1 && best.every(errors => errors.every(error => error.keyword === 'type' && String(error.params.type) === 'null' && childOf(error.instancePath, at))))
    return [{ ...summary, keyword: 'exclusive', params: { properties: [...new Set(best.flatMap(errors => errors.map(error => error.instancePath.slice(at.length + 1))))] } }]
  return best[0]!
}

const unescapePointer = (segment: string) => segment.replaceAll('~1', '/').replaceAll('~0', '~')
function valueAt(value: unknown, path: string[]): unknown {
  let current = value
  for (const segment of path) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}
function schemaAt(schema: JsonSchema, schemaPath: string): JsonSchema | undefined {
  let current: unknown = schema
  for (const segment of schemaPath.replace(/^#\/?/, '').split('/').slice(0, -1).map(unescapePointer)) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current && typeof current === 'object' ? (current as JsonSchema) : undefined
}
const label = (path: string[]) => path.map((segment, index) => /^\d+$/.test(segment) ? `[${segment}]` : index ? `.${segment}` : segment).join('')
const quote = (key: string) => JSON.stringify(key.length > 40 ? `${key.slice(0, 40)}…` : key)
const TYPE_WORDS: Record<string, string> = { string: 'a string', integer: 'an integer', number: 'a number', boolean: 'true or false', object: 'an object', array: 'a list', null: 'null' }
function typeWords(types: string): string {
  const list = types.split(',').filter(Boolean)
  const shown = list.length > 1 ? list.filter(type => type !== 'null') : list
  return shown.map(type => TYPE_WORDS[type] ?? type).join(' or ')
}
function oneOf(values: unknown): string {
  const list = (Array.isArray(values) ? values : []).filter(value => value !== null).map(value => JSON.stringify(value))
  return list.length === 1 ? list[0]! : `one of ${list.join(', ')}`
}
function numberRange(node: JsonSchema | undefined): string {
  const what = [node?.type].flat().includes('integer') ? 'an integer' : 'a number'
  const { minimum: min, maximum: max, exclusiveMinimum: above, exclusiveMaximum: below } = node ?? {}
  if (min !== undefined && max !== undefined) return `${what} from ${min} to ${max}`
  const bounds = [min !== undefined ? `at least ${min}` : above !== undefined ? `above ${above}` : '', max !== undefined ? `at most ${max}` : below !== undefined ? `below ${below}` : '']
  return `${what} ${bounds.filter(Boolean).join(' and ')}`
}
function itemRange(node: JsonSchema | undefined): string {
  const { minItems: min, maxItems: max } = node ?? {}
  if (min !== undefined && max !== undefined) return `a list of ${min}–${max} items`
  return min !== undefined ? `a list of at least ${min} items` : `a list of at most ${max} items`
}

function describe(action: string, schema: JsonSchema, args: unknown, error: SchemaError): string {
  const path = error.instancePath.split('/').slice(1).map(unescapePointer)
  let prefix = ''
  let relative = path
  let subject = action
  // A batch step's input is named as the step: steps[1] (wait_for): ...
  if (path[0] === 'steps' && /^\d+$/.test(path[1] ?? '')) {
    const stepAction = valueAt(args, ['steps', path[1]!, 'action'])
    if (path[2] === 'action' && error.keyword === 'enum') return `steps[${path[1]}]: ${batchActionProblem(stepAction)}`
    if (path[2] === 'input' && typeof stepAction === 'string') {
      prefix = `steps[${path[1]}] (${stepAction}): `
      relative = path.slice(3)
      subject = stepAction
    }
  }
  const name = label(relative) || label(path)
  const value = valueAt(args, path)
  switch (error.keyword) {
    case 'additionalProperties': {
      const key = String(error.params.additionalProperty)
      const unknownValue = valueAt(value, [key])
      const accepted = Object.keys((schemaAt(schema, error.schemaPath)?.properties as Record<string, unknown> | undefined) ?? {})
      const takes = accepted.length ? `; ${relative.length ? name : prefix ? 'the step' : `browser_${action}`} takes ${accepted.join(', ')}` : ''
      const parent = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
      if (!relative.length) {
        const hint = argumentHint(subject, key, unknownValue, parent)
        return `${prefix}Unknown argument ${quote(key)}${hint ? `: ${hint}` : takes}.`
      }
      const hint = name === 'expect' ? argumentHint('expect', key, unknownValue, parent) : undefined
      return `${prefix}${name} does not take ${quote(key)}${hint ? `: ${hint}` : takes}.`
    }
    case 'required':
      return `${prefix}${name ? `${name}.` : ''}${String(error.params.missingProperty)} is required.`
    case 'requiredOne':
      return `${prefix}${name} needs one of ${(error.params.properties as string[]).join(', ')}.`
    case 'exclusive': {
      const properties = error.params.properties as string[]
      return `${prefix}${name} takes ${properties.length === 2 ? `${properties[0]} or ${properties[1]}, not both` : `only one of ${properties.join(', ')}`}.`
    }
    case 'shapes':
      return `${prefix}${name} must be ${[...(error.params.values as unknown[]).map(item => JSON.stringify(item)), ...(error.params.types as string[]).map(type => typeWords(type))].join(' or ')}.`
    case 'type': {
      const field = relative.at(-1)
      if (typeof value === 'string' && (field === 'query' || field === 'scope' || field === 'target')) return prefix + locatorStringProblem(name, value)
      // Say the whole shape the schema takes there, bounds and allowed values included.
      const node = schemaAt(schema, error.schemaPath)
      if (Array.isArray(node?.enum)) return `${prefix}${name} must be ${oneOf(node.enum)}.`
      if (node && ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'].some(key => node[key] !== undefined)) return `${prefix}${name} must be ${numberRange(node)}.`
      const items = node?.items as JsonSchema | undefined
      if (String(error.params.type) === 'array' && typeof items?.type === 'string') return `${prefix}${name} must be a list of ${items.type === 'boolean' ? 'true/false value' : items.type}s.`
      return `${prefix}${name || 'The arguments'} must be ${typeWords(String(error.params.type))}.`
    }
    case 'enum':
      return `${prefix}${name} must be ${oneOf(error.params.allowedValues)}.`
    case 'const':
      return `${prefix}${name} must be ${JSON.stringify(error.params.allowedValue)}.`
    case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum':
      return `${prefix}${name} must be ${numberRange(schemaAt(schema, error.schemaPath))}.`
    case 'minItems': case 'maxItems':
      return `${prefix}${name} must be ${itemRange(schemaAt(schema, error.schemaPath))}.`
    case 'minLength':
      return `${prefix}${name} must ${Number(error.params.limit) <= 1 ? 'not be empty' : `have at least ${error.params.limit} characters`}.`
    case 'maxLength':
      return `${prefix}${name} must have at most ${error.params.limit} characters.`
    case 'pattern':
      return error.params.pattern === '\\S' ? `${prefix}${name} must not be blank.` : `${prefix}${name} must match the pattern ${String(error.params.pattern)}.`
    case 'uniqueItems':
      return `${prefix}${name} must not repeat an item.`
    default:
      return `${prefix}${name || 'The arguments'} ${error.message ?? 'is invalid'}.`
  }
}
