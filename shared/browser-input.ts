/**
 * Browser-state-independent argument checks, ported from r5d-browser
 * (browser-input.ts, browser-control-input.ts, browser-wait-input.ts,
 * snapshot-input.ts). The server runs them before admission so a model can
 * correct mistakes without an effect having been dispatched; the extension
 * re-runs the parsers it needs. JSON-Schema type checks happen separately.
 */
import { batchActions, MAX_VIEWPORT_DIMENSION, observedActions } from './browser-tools'
import { BROWSER_SESSION_REFERENCE_PROBLEM, browserSessionNameProblem, isBrowserSessionReference } from './browser-sessions'
import { validateDocumentURL } from './document-url'
import { REF_FORMAT_PROBLEM, REF_PATTERN } from './browser-refs'
import { screenshotInputProblem } from './screenshot-input'
import { httpAuthInputProblem } from './http-auth'
import { profileInputProblem } from './profiling'
import { clampWaitMs, DEFAULT_WAIT_MS, MAX_IGNORE_URLS, MAX_NETWORK_QUIET_MS, MAX_WAIT_MS, MIN_NETWORK_QUIET_MS, MIN_WAIT_MS, textMatch } from './wait-conditions'

export { REF_PATTERN } from './browser-refs'

export class BrowserInputError extends Error {
  readonly code = 'invalid_browser_input'
  /**
   * `hinted`: the message already says how to correct the call, so generic guidance is not appended.
   * `missing`: no wait condition was given, which an unknown argument may have meant to give.
   */
  constructor(message: string, readonly hinted = false, readonly missing = false) { super(message) }
}
const fail = (message: string, hinted = false, missing = false): never => { throw new BrowserInputError(message, hinted, missing) }

/** Correctable guidance shared by schema and semantic pre-admission failures. */
export const READ_PAGE_INPUT_GUIDANCE =
  'Nothing was dispatched. Omit unused scope/query or use null parents, not empty/all-null locator objects. Keep an intended scope/query and correct it to exactly one locator strategy (role may include name); do not remove it merely to bypass validation. For an ordinary whole-page outline only, use {"tabId":"<returned tabId>"}. For an initial search, use {"tabId":"<returned tabId>","query":{"role":"textbox"}}. Omit offset, limit and snapshotId for ordinary outlines; use only a snapshotId returned by a previous search for continuation, never invent one.'

export const BROWSER_RECOVERY =
  'Input dispatch is not task completion. Inspect expanded/focused state, wait for the expected condition, then use a scoped or full snapshot and a screenshot before another click. Depth/clipping can omit portals. Never repeat an uncertain mutation without checking its outcome. Use trusted input for controlled/custom editors; JavaScript mutation is an explicit escape hatch.'

type InputFields = { required: readonly string[]; optional: readonly string[] }
export const browserInputFields = {
  list_tabs: { required: [], optional: [] },
  list_downloads: { required: [], optional: [] },
  create_upload: { required: ['name', 'size'], optional: ['sha256'] },
  create_download: { required: [], optional: ['resourceUri', 'resourceUris', 'downloadId', 'fileId'] },
  retry_download_capture: { required: ['downloadId'], optional: [] },
  runtime_health: { required: [], optional: [] },
  runtime_recover: { required: ['operationId', 'approval', 'method'], optional: [] },
  transfer_status: { required: [], optional: ['resourceId', 'transferId'] },
  capture_secrets: { required: ['tabId', 'code'], optional: ['frames'] },
  list_secrets: { required: [], optional: [] },
  delete_secrets: { required: ['vaultIds'], optional: [] },
  create_secret_export: { required: ['vaultId', 'names'], optional: ['format'] },
  create_forward: { required: ['browserPort', 'targetPort'], optional: ['browserHost', 'targetHost', 'ttlMs'] },
  list_forwards: { required: [], optional: [] },
  stop_forward: { required: ['forwardId'], optional: [] },
  open_tab: { required: [], optional: ['url', 'disposition', 'retention', 'session'] },
  create_session: { required: ['name'], optional: [] },
  list_sessions: { required: [], optional: [] },
  end_session: { required: ['session'], optional: [] },
  close_tab: { required: ['tabId'], optional: [] },
  navigate: { required: ['tabId', 'url'], optional: [] },
  set_viewport: { required: ['tabId'], optional: ['width', 'height', 'reset'] },
  read_page: { required: ['tabId'], optional: ['depth', 'maxChars', 'scope', 'query', 'frames', 'offset', 'limit', 'snapshotId', 'interactive', 'filter', 'boxes'] },
  screenshot: { required: ['tabId'], optional: ['fullPage', 'crop', 'ref', 'selector', 'deliver'] },
  move_mouse: { required: ['tabId', 'x', 'y'], optional: [] },
  mouse_click: { required: ['tabId'], optional: ['ref', 'target', 'x', 'y', 'button', 'clickCount', 'expectNavigation'] },
  scroll: { required: ['tabId'], optional: ['ref', 'target', 'direction', 'amount', 'x', 'y'] },
  wait_for: { required: ['tabId'], optional: ['text', 'textGone', 'exact', 'target', 'scope', 'frames', 'match', 'url', 'loadState', 'networkQuietMs', 'ignoreUrls', 'time', 'state', 'timeoutMs'] },
  form_input: { required: ['tabId'], optional: ['ref', 'target', 'value', 'values', 'checked'] },
  keyboard: { required: ['tabId', 'keys'], optional: ['modifiers', 'expectNavigation'] },
  keyboard_type: { required: ['tabId', 'text'], optional: ['mode', 'delayMs'] },
  run_js: { required: ['tabId', 'code', 'intent', 'reason'], optional: [] },
  upload_files: { required: ['tabId', 'fileIds'], optional: ['ref', 'selector', 'chooserId', 'frames'] },
  capabilities: { required: ['tabId'], optional: [] },
  batch: { required: ['tabId', 'steps'], optional: ['budgetMs'] },
  inspect: { required: ['tabId'], optional: ['ref', 'selector', 'maxChars'] },
  hover: { required: ['tabId'], optional: ['ref', 'target', 'modifiers'] },
  drag: { required: ['tabId'], optional: ['sourceRef', 'targetRef', 'from', 'to', 'steps', 'modifiers'] },
  select_text: { required: ['tabId'], optional: ['ref', 'target', 'start', 'end', 'text', 'occurrence'] },
  edit_text: { required: ['tabId', 'mode', 'text'], optional: ['ref', 'target'] },
  events: { required: ['tabId'], optional: ['kind', 'after', 'limit', 'timeoutMs'] },
  handle_dialog: { required: ['tabId', 'dialogId', 'decision'], optional: ['promptText', 'vaultId', 'names', 'expectedOrigin'] },
  diagnostics: { required: ['tabId'], optional: ['kind', 'after', 'limit', 'level', 'since', 'failedOnly'] },
  profile: { required: ['tabId', 'mode'], optional: ['type', 'recordingId', 'samplingIntervalUs', 'includeCollected', 'maxDurationMs'] },
  performance_metrics: { required: ['tabId'], optional: ['gc'] },
  history: { required: ['tabId', 'direction'], optional: [] },
  present: { required: ['tabId', 'mode'], optional: [] },
  tab_lifecycle: { required: ['tabId', 'mode'], optional: ['preserveViewport'] },
  clipboard: { required: ['tabId', 'mode', 'scope', 'intent'], optional: ['text'] },
  cancel_transfer: { required: [], optional: ['tabId', 'eventId', 'resourceId', 'transferId'] },
  export_page: { required: ['tabId', 'format'], optional: ['assetIds'] },
  webmcp_list: { required: ['tabId'], optional: [] },
  webmcp_call: { required: ['tabId', 'arguments', 'intent'], optional: ['toolId', 'name', 'timeoutMs'] },
  watch: { required: [], optional: ['tabId'] },
  watch_ticket: { required: [], optional: ['tabId'] },
  takeover: { required: ['tabId'], optional: ['reason'] },
  takeover_status: { required: ['tabId'], optional: ['waitMs'] },
  takeover_reclaim: { required: ['tabId'], optional: ['reason', 'waitMs'] },
  session_end: { required: [], optional: [] },
} satisfies Record<string, InputFields>
export type BrowserInputAction = keyof typeof browserInputFields
export const isBrowserInputAction = (value: string): value is BrowserInputAction => Object.hasOwn(browserInputFields, value)

export type SnapshotTarget = { ref?: string; selector?: string; role?: string; name?: string; text?: string; label?: string; placeholder?: string; testId?: string; exact?: boolean }
export type SnapshotInput = { depth?: number; maxChars: number; scope?: SnapshotTarget; query?: SnapshotTarget; frames: string[]; offset: number; limit: number; snapshotId?: string; interactive: boolean; boxes: boolean }
/** Default outline budget (CLI snapshot-input.ts): a compact outline of a typical application page fits. */
export const DEFAULT_OUTLINE_MAX_CHARS = 15_000
export type WaitState = 'visible' | 'hidden' | 'attached' | 'detached' | 'enabled' | 'disabled'
export type WaitInput = {
  target?: SnapshotTarget
  scope?: SnapshotTarget
  frames: string[]
  state: WaitState
  match: 'unique' | 'any' | 'all'
  /** At most MAX_WAIT_MS: a larger request waits that long; repeat the call to keep waiting. */
  timeoutMs: number
  url?: string
  loadState?: 'load' | 'domcontentloaded' | 'networkidle'
  /** Wait until no counted request started or finished for this long and none is in flight (!732). */
  networkQuietMs?: number
  ignoreUrls?: string[]
  /** A pause (`time`, in seconds, as milliseconds), at most timeoutMs. */
  sleepMs?: number
}
export type NavigationExpectation = { url?: string; waitUntil: 'commit' | 'domcontentloaded' | 'load'; timeoutMs: number }
export type BrowserViewport = { width: number; height: number }

// ---------------------------------------------------------------- normalize

/** Arguments a tool accepts at the top level, in the order messages list them. */
export function acceptedArguments(action: BrowserInputAction): string[] {
  const fields: InputFields = browserInputFields[action]
  return [...fields.required, ...fields.optional, ...(['mouse_click', 'move_mouse', 'scroll', 'drag'].includes(action) ? ['screenshotId'] : []), ...(observedActions.has(action) ? ['observe', 'expect'] : [])]
}

/** Optional nulls are treated as omission for compatibility. This does not
 * assume a provider transformation; required/unknown fields are never discarded. */
export function normalizeBrowserInput(action: BrowserInputAction, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const fields: InputFields = browserInputFields[action]
  const accepted = acceptedArguments(action)
  const unknown = Object.keys(input).filter(key => !accepted.includes(key))
  if (unknown.length) fail(unknownArguments(action, unknown, input, accepted), true)
  for (const key of fields.required) if (input[key] === null || input[key] === undefined) fail(missingArgument(key), true)
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) if (value !== null) normalized[key] = value
  return normalized
}

const missingArgument = (key: string) => key === 'tabId' ? '"tabId" is required: the tabId returned by browser_list_tabs or browser_open_tab.' : `"${key}" is required.`
/** A caller's value quoted back in a message, bounded. */
const quoted = (value: string, max = 60) => JSON.stringify(value.length > max ? `${value.slice(0, max)}…` : value)
const mentions = (value: unknown, pattern: RegExp) => { try { return pattern.test(JSON.stringify(value) ?? '') } catch { return false } }
const WAIT_CONDITIONS = ['text', 'textGone', 'target', 'url', 'loadState', 'networkQuietMs', 'time'] as const
const EXPECT_CONDITIONS = ['text', 'textGone', 'target', 'url', 'networkQuietMs'] as const
const NETWORK_QUIET_HINT = 'to wait until network requests settle use networkQuietMs, for example {"networkQuietMs": 500}'
/** Tools with a timeoutMs argument of their own. */
const TIMEOUT_TOOLS = new Set(['wait_for', 'events', 'webmcp_call', 'expect'])

/**
 * How to correct an unknown argument, for the shapes models commonly send
 * (Threadline !732/!733): a lowercase clause, or undefined.
 */
export function argumentHint(action: string, key: string, value: unknown, input?: Readonly<Record<string, unknown>>): string | undefined {
  const roleName = () => `{"role": ${typeof input?.role === 'string' ? quoted(input.role) : '"button"'}, "name": ${typeof input?.name === 'string' ? quoted(input.name) : '"…"'}}`
  if (action === 'wait_for' || action === 'expect') {
    if (key === 'role' || key === 'name') return `use target: ${roleName()}`
    if (['ref', 'selector', 'label', 'placeholder', 'testId'].includes(key)) return `use target: {${JSON.stringify(key)}: ${typeof value === 'string' ? quoted(value) : '"…"'}}`
    if (/^(conditions?|type|kind|until|waitFor|event|predicate)$/i.test(key)) {
      if (mentions(value, /network|idle|request|quiet|settle|xhr|fetch/i)) return NETWORK_QUIET_HINT
      if (mentions(value, /url|navigat/i)) return action === 'expect'
        ? 'for a URL change use expectNavigation: {"url": "…"} on the action (armed before it runs), or expect: {"url": "…"}'
        : 'for a URL use url: "**/path" (a glob); for a navigation an action starts, use expectNavigation on that action'
      if (mentions(value, /text|visible|appear|hidden|gone/i)) return 'to wait for text use {"text": "…"}, or {"textGone": "…"} until it disappears'
      return `give one condition: ${(action === 'expect' ? EXPECT_CONDITIONS : WAIT_CONDITIONS).join(', ')}`
    }
    if (/^(idle|idleMs|quiet|quietMs|networkIdle|networkIdleMs|network_idle|networkidle|settle|settleMs)$/i.test(key)) return NETWORK_QUIET_HINT
    if (/^(ms|milliseconds|seconds|duration|delay|sleep|sleepMs|wait|waitMs|pause)$/i.test(key) || (action === 'expect' && key === 'time'))
      return action === 'expect' ? 'expect does not pause; call browser_wait_for {"time": 2} for a pause' : 'to pause use time, in seconds, for example {"time": 2}'
    if (/^(visible|hidden|gone|disappear|disappeared)$/i.test(key)) return 'use text with state, or textGone for text that should disappear'
    if (key === 'waitUntil') return action === 'expect' ? 'for a navigation use expectNavigation: {"waitUntil": …} on the action' : 'use loadState, or networkQuietMs to wait until requests an action started settle'
    if (action === 'expect' && ['loadState', 'scope', 'frames', 'match'].includes(key)) return `expect takes ${EXPECT_FIELDS.join(', ')}; call browser_wait_for for ${key}`
  }
  if (key === 'timeout') return TIMEOUT_TOOLS.has(action) ? 'use timeoutMs (milliseconds)' : undefined
  if (key === 'timeoutMs' && !TIMEOUT_TOOLS.has(action)) {
    const limits = [...(observedActions.has(action) ? ['expect.timeoutMs'] : []), ...(action === 'mouse_click' || action === 'keyboard' ? ['expectNavigation.timeoutMs'] : [])]
    return limits.length ? `this action takes no timeout; limit the wait for its result in ${limits.join(' or ')}` : 'this tool takes no timeout'
  }
  if (action === 'read_page' && ['selector', 'text', 'role', 'name', 'ref', 'label', 'placeholder', 'testId'].includes(key))
    return `use query: {${JSON.stringify(key)}: …} to search, or scope: {${JSON.stringify(key)}: …} to read one subtree`
  // Actions that take a target locator (!734) instead of a ref.
  if ((browserInputFields as Record<string, InputFields>)[action]?.optional.includes('target') && ['selector', 'text', 'role', 'name', 'label', 'placeholder', 'testId'].includes(key))
    return key === 'role' || key === 'name' ? `use target: ${roleName()}, or a ref from browser_read_page`
      : `use target: {${JSON.stringify(key)}: ${typeof value === 'string' ? quoted(value) : '"…"'}}, or a ref from browser_read_page`
  return undefined
}

/** One message for unknown arguments: each with its hint (keys with the same hint together), else the accepted arguments. */
function unknownArguments(action: string, keys: string[], input: Readonly<Record<string, unknown>>, accepted: readonly string[]): string {
  const label = action === 'expect' ? 'expect does not take' : 'Unknown argument'
  const sentences: string[] = []
  const hinted = new Map<string, string[]>()
  const plain: string[] = []
  for (const key of keys.slice(0, 3)) {
    const hint = argumentHint(action, key, input[key], input)
    if (hint) hinted.set(hint, [...(hinted.get(hint) ?? []), quoted(key, 40)])
    else plain.push(quoted(key, 40))
  }
  for (const [hint, names] of hinted) sentences.push(`${label}${names.length > 1 && action !== 'expect' ? 's' : ''} ${names.join(', ')}: ${hint}.`)
  if (plain.length) sentences.push(`${label}${plain.length > 1 && action !== 'expect' ? 's' : ''} ${plain.join(', ')}; ${action === 'expect' ? 'expect' : `browser_${action}`} takes ${accepted.join(', ')}.`)
  if (keys.length > 3) sentences.push(`${keys.length - 3} more unknown.`)
  return sentences.join(' ')
}

// ---------------------------------------------------------------- observe / controls

export function parseObservation(value: unknown): { mode: 'summary' | 'full'; maxChars: number } | undefined {
  if (value === undefined || value === null || value === false) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('observe must be an object such as {"mode": "summary"} (or {} for the default), or false to opt out.', true)
  const v = value as Record<string, unknown>
  const mode = v.mode ?? 'summary'
  const maxChars = v.maxChars ?? 6000
  if (!['summary', 'full'].includes(String(mode)) || !Number.isInteger(maxChars) || Number(maxChars) < 1000 || Number(maxChars) > 30000)
    fail('observe requires mode summary/full and maxChars from 1000 to 30000.')
  return { mode: mode as 'summary' | 'full', maxChars: Number(maxChars) }
}

export function validateControlInput(action: string, input: Record<string, unknown>): void {
  const integer = (name: string, min: number, max: number) => {
    if (input[name] !== undefined && (!Number.isInteger(input[name]) || Number(input[name]) < min || Number(input[name]) > max))
      fail(`${name} must be an integer from ${min} to ${max}.`)
  }
  const string = (name: string, max = 2000) => {
    if (typeof input[name] !== 'string' || !String(input[name]).trim().length || String(input[name]).length > max) fail(`Invalid ${name}.`)
  }
  const choice = (name: string, choices: string[]) => {
    if (!choices.includes(String(input[name]))) fail(`${name} must be ${choices.join('/')}.`)
  }
  const ref = (name = 'ref') => {
    string(name)
    if (!REF_PATTERN.test(String(input[name]))) fail(`Invalid ${name}; read the page for a current ref.`)
  }
  if (observedActions.has(action)) parseObservation(input.observe)
  if (action === 'open_tab' && input.retention !== undefined) choice('retention', ['temporary', 'retained'])
  if (action === 'open_tab' && input.disposition !== undefined) choice('disposition', ['tab', 'window'])
  if (action === 'hover' || action === 'select_text' || action === 'edit_text' || action === 'form_input') {
    if ((input.ref === undefined) === (input.target === undefined)) fail(`${action} requires exactly one of ref or target.`)
    if (input.ref !== undefined) ref()
    else parseActionTarget(input.target)
  }
  if (action === 'inspect') {
    if ((input.ref === undefined) === (input.selector === undefined)) fail('inspect requires exactly one ref or selector.')
    if (input.ref !== undefined) ref()
    else string('selector')
    integer('maxChars', 100, 10000)
  }
  if (action === 'drag') {
    if (input.sourceRef !== undefined || input.targetRef !== undefined) {
      ref('sourceRef')
      ref('targetRef')
      if (input.from !== undefined || input.to !== undefined) fail('drag takes refs or coordinates, not both.')
    } else
      for (const key of ['from', 'to']) {
        const p = input[key] as Record<string, unknown> | undefined
        if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y))
          fail('drag requires finite from/to x/y coordinates.')
      }
    integer('steps', 2, 100)
  }
  if (input.modifiers !== undefined && (!Array.isArray(input.modifiers) || input.modifiers.some(m => !['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'].includes(String(m)))))
    fail('Invalid keyboard modifiers.')
  if (action === 'select_text') {
    if (input.text !== undefined) {
      string('text', 10000)
      if (input.start !== undefined || input.end !== undefined) fail('Select text or offsets, not both.')
    } else {
      if (input.start === undefined) fail('select_text requires text or start (UTF-16 offset).')
      integer('start', 0, 1000000)
      integer('end', 0, 1000000)
    }
    integer('occurrence', 1, 10000)
  }
  if (action === 'edit_text') {
    choice('mode', ['replace', 'type', 'paste'])
    if (typeof input.text !== 'string' || input.text.length > (input.mode === 'type' ? 500 : 100000)) fail('Invalid or oversized text.')
  }
  if (action === 'history') choice('direction', ['back', 'forward', 'reload'])
  if (action === 'present') choice('mode', ['focus', 'show', 'hide'])
  if (action === 'tab_lifecycle') choice('mode', ['retain', 'temporary', 'handoff', 'cleanup'])
  if (action === 'handle_dialog') {
    string('dialogId', 100)
    choice('decision', ['accept', 'dismiss'])
    if (input.promptText !== undefined && (typeof input.promptText !== 'string' || input.promptText.length > 10000)) fail('Invalid promptText.')
    // An HTTP sign-in with names of local vault values, never the values (!799).
    const problem = httpAuthInputProblem(input)
    if (problem) fail(problem, true)
  }
  if (action === 'events' || action === 'diagnostics') {
    integer('timeoutMs', 500, 25000)
    integer('after', 0, Number.MAX_SAFE_INTEGER)
    integer('limit', 1, 200)
    if (input.kind !== undefined)
      choice('kind', action === 'diagnostics' ? ['console', 'page_error', 'request'] : ['dialog', 'chooser', 'download', 'navigation', 'action'])
    if (input.since !== undefined && (typeof input.since !== 'string' || !Number.isFinite(Date.parse(input.since)))) fail('since must be a valid ISO timestamp.')
  }
  if (action === 'cancel_transfer' && input.eventId !== undefined) string('eventId', 100)
  if (action === 'profile') {
    const problem = profileInputProblem(input)
    if (problem) fail(problem)
  }
  if (action === 'clipboard') {
    choice('mode', ['read', 'write'])
    choice('scope', ['system'])
    string('intent')
    if (input.mode === 'write' && (typeof input.text !== 'string' || input.text.length > 100000)) fail('Clipboard text is limited to 100000 characters.')
  }
  if (action === 'export_page') {
    choice('format', ['text', 'html', 'pdf', 'assets'])
    if (input.assetIds !== undefined && (input.format !== 'assets' || !Array.isArray(input.assetIds) || input.assetIds.length < 1 || input.assetIds.length > 20 || input.assetIds.some(id => typeof id !== 'string' || id.length > 100)))
      fail('assetIds requires assets format and 1–20 observed ids.')
  }
  if (action === 'webmcp_call') {
    if ((input.toolId === undefined) === (input.name === undefined)) fail('webmcp_call requires exactly one of name or toolId.')
    if (input.toolId !== undefined) string('toolId', 100)
    else string('name', 256)
    string('intent')
    if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments) || JSON.stringify(input.arguments).length > 50000)
      fail('WebMCP arguments must be an object of at most 50000 characters.')
    integer('timeoutMs', 500, 25000)
  }
  if (action === 'run_js') {
    choice('intent', ['read', 'mutate'])
    string('reason')
    if (typeof input.code !== 'string' || !input.code.trim() || input.code.length > 100000) fail('run_js code must be 1–100000 characters.')
  }
  if (action === 'batch') {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 8)
      fail('steps must be a list of 1–8 steps in one tab, each {"action": "mouse_click", "input": {"ref": "e12"}}.', true)
    integer('budgetMs', 500, 30000)
    for (const [index, step] of (input.steps as unknown[]).entries()) {
      const at = `steps[${index}]`
      if (!step || typeof step !== 'object' || Array.isArray(step)) fail(`${at} must be an object such as {"action": "mouse_click", "input": {"ref": "e12"}}.`, true)
      const { action: stepAction, input: stepInput, ...rest } = step as Record<string, unknown>
      if (typeof stepAction !== 'string' || !batchActions.has(stepAction)) fail(`${at}: ${batchActionProblem(stepAction)}`, true)
      if (stepInput === undefined && Object.keys(rest).length)
        fail(`${at} (${stepAction}): put the step's arguments in input, as {"action": ${JSON.stringify(stepAction)}, "input": {${Object.keys(rest).slice(0, 3).map(key => `${quoted(key, 40)}: …`).join(', ')}}}.`, true)
      if (Object.keys(rest).length) fail(`${at} (${stepAction}): a step takes only action and input, not ${Object.keys(rest).slice(0, 3).map(key => quoted(key, 40)).join(', ')}.`, true)
      if (!stepInput || typeof stepInput !== 'object' || Array.isArray(stepInput)) fail(`${at} (${stepAction}): input must be an object with the step's arguments, without tabId.`, true)
      if ('tabId' in (stepInput as object)) fail(`${at} (${stepAction}): input must not include tabId; every step runs in the batch's tab.`, true)
    }
  }
}

/** Step actions models reach for, mapped to the batch step that does it. */
const BATCH_ACTION_ALIASES: Record<string, string> = {
  click: 'mouse_click', dblclick: 'mouse_click', tap: 'mouse_click', type: 'keyboard_type', type_text: 'keyboard_type', fill: 'form_input',
  select: 'form_input', press: 'keyboard', key: 'keyboard', keys: 'keyboard', keypress: 'keyboard', wait: 'wait_for', waitFor: 'wait_for',
  snapshot: 'read_page', read: 'read_page', pause: 'sleep', delay: 'sleep',
}
/** Why a batch step's action is not one, and which step to use instead. */
export function batchActionProblem(action: unknown): string {
  const steps = [...batchActions].join(', ')
  if (typeof action !== 'string') return `action is required: one of ${steps}.`
  const name = action.replace(/^browser_/, '')
  const instead = batchActions.has(name) ? `step actions drop the browser_ prefix: use ${JSON.stringify(name)}` : Object.hasOwn(BATCH_ACTION_ALIASES, name) ? `use ${JSON.stringify(BATCH_ACTION_ALIASES[name])}` : 'it is not a batch step (no nested batches, tab switches, scripts or transfers)'
  return `action ${quoted(action, 40)}: ${instead}. Steps are ${steps}.`
}

// ---------------------------------------------------------------- snapshot / wait

function target(value: unknown, field: string): SnapshotTarget | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') fail(locatorStringProblem(field, value), true)
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field} must be a locator object, such as {"text": "…"} or {"role": "button", "name": "…"}.`, true)
  const result = Object.fromEntries(Object.entries(value as object).filter(([, v]) => v !== null)) as SnapshotTarget
  const keys = ['ref', 'selector', 'role', 'name', 'text', 'label', 'placeholder', 'testId'] as const
  for (const [key, item] of Object.entries(result)) {
    if (key === 'exact') {
      if (typeof item !== 'boolean') fail(`${field}.exact must be a boolean.`)
    } else if (!keys.includes(key as (typeof keys)[number])) {
      fail(`${field} has no field ${quoted(key, 40)}; a locator takes one of ref, selector, role (with optional name), name, text, label, placeholder or testId, and exact.`)
    } else if (typeof item !== 'string' || !item.trim() || item.length > 2000) {
      fail(`${field}.${key} must be nonempty text of at most 2000 characters.`)
    }
  }
  const strategies = keys.filter(key => result[key] !== undefined && !(key === 'name' && result.role))
  if (strategies.length !== 1) fail(strategies.length > 1
    ? `${field} combines ${strategies.join(' and ')}; give exactly one of ref, selector, role (with optional name), name, text, label, placeholder or testId.`
    : `${field} requires one of ref, selector, role (with optional name), name, text, label, placeholder or testId.`)
  if (result.ref && !REF_PATTERN.test(result.ref)) fail(`${field}.ref must be a browser snapshot ref.`)
  if (result.role && !/^[a-z]+$/.test(result.role)) fail(`${field}.role must be an ARIA role.`)
  return result
}

/**
 * An action's `target` (!734): the locator grammar of browser_wait_for's target
 * (name requires role), resolved by the runtime to exactly one visible element
 * of the main document when the action runs.
 */
export function parseActionTarget(value: unknown): SnapshotTarget {
  const result = target(value, 'target')
  if (!result) fail('target must be a locator object.')
  if (result!.name && !result!.role) fail('target.name requires role: use {"role":"button","name":"Save"}, or one of text, label, placeholder, testId, selector or ref.')
  return result!
}

/** A locator given as a plain string (Threadline !733): say which object to send instead. */
export function locatorStringProblem(field: string, value: string): string {
  const trimmed = value.trim()
  const selector = /^[#.[]/.test(trimmed) || /[[\]=>:]/.test(trimmed) || /^[a-z][a-z0-9-]*[.#][\w-]/i.test(trimmed)
  const example = REF_PATTERN.test(trimmed) ? `{"ref": ${quoted(trimmed)}}`
    : selector ? `{"selector": ${quoted(value)}}`
      : `{"text": ${quoted(value)}} for text on the page, or {"role": "button", "name": ${quoted(value)}} for a control`
  return `${field} must be a locator object, not a string: use ${example}.`
}

export function parseSnapshotInput(input: Readonly<Record<string, unknown>>): SnapshotInput {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = input[key] ?? fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(`read_page ${key} must be an integer from ${min} to ${max}.`)
    return value as number
  }
  const scope = target(input.scope, 'scope')
  const query = target(input.query, 'query')
  const frames = input.frames ?? []
  if (!Array.isArray(frames) || frames.length > 10 || frames.some(item => typeof item !== 'string' || !item.trim() || item.length > 2000))
    fail('read_page frames must contain at most ten iframe selectors, outermost first.')
  if ((frames as string[]).some(selector => selector.includes('internal:control=enter-frame')))
    fail('Provide separate frames selectors, outermost first, instead of embedded frame traversal.')
  if (scope?.ref && (frames as string[]).length) fail('A scope ref already identifies its frame; omit frames when scoping by ref.')
  const offset = integer('offset', 0, 0, 1_000_000)
  if (!query && (input.offset != null || input.limit != null || input.snapshotId != null)) fail('read_page offset, limit and snapshotId require query.')
  if (input.snapshotId != null && (typeof input.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(input.snapshotId)))
    fail('read_page snapshotId must be the hash returned by the previous search.')
  if (offset > 0 && !input.snapshotId) fail('Continuing a search requires its snapshotId, so changed pages cannot silently skip matches.')
  for (const key of ['interactive', 'boxes'])
    if (input[key] != null && typeof input[key] !== 'boolean') fail(`read_page ${key} must be a boolean.`)
  // filter: "interactive" is an alias other browser tools taught agents; it must
  // never come back as an unfiltered outline.
  if (input.filter != null && input.filter !== 'interactive' && input.filter !== 'all')
    fail('read_page filter must be "interactive" (the same as interactive: true) or "all".')
  if (input.filter != null && input.interactive != null && (input.filter === 'interactive') !== input.interactive)
    fail('read_page filter and interactive disagree; pass only interactive.')
  const interactive = input.interactive === true || input.filter === 'interactive'
  if (interactive && query) fail('read_page interactive filters an outline; omit it when searching with query.')
  return {
    scope,
    query,
    frames: frames as string[],
    offset,
    limit: integer('limit', 20, 1, 100),
    maxChars: integer('maxChars', DEFAULT_OUTLINE_MAX_CHARS, 1000, 200_000),
    ...(input.depth == null ? {} : { depth: integer('depth', 50, 1, 50) }),
    ...(input.snapshotId ? { snapshotId: input.snapshotId as string } : {}),
    interactive,
    boxes: input.boxes === true,
  }
}

/** Whether a preflighted call asks for an interactive outline, directly or as a batch step:
 * a runtime without outline views would return the whole outline instead. */
export function requestsInteractiveOutline(action: string, input: Readonly<Record<string, unknown>>): boolean {
  const asks = (value: Readonly<Record<string, unknown>>) => value.interactive === true || value.filter === 'interactive'
  if (action === 'read_page') return asks(input)
  return action === 'batch' && Array.isArray(input.steps) && (input.steps as { action?: unknown; input?: Record<string, unknown> }[])
    .some(step => step?.action === 'read_page' && !!step.input && asks(step.input))
}

/** expectNavigation keeps the strict 500–25000 bound of its schema. */
function timeout(value: unknown): number {
  const result = value ?? 10_000
  if (typeof result !== 'number' || !Number.isInteger(result) || result < 500 || result > 25_000) fail('timeoutMs must be an integer from 500 to 25000.')
  return result as number
}

/** A wait's timeoutMs: one call waits at most MAX_WAIT_MS, so a larger value waits that long (!732). */
function waitTimeout(value: unknown, fallback: number): number {
  const result = value ?? fallback
  if (typeof result !== 'number' || !Number.isInteger(result) || result < MIN_WAIT_MS)
    fail(`timeoutMs must be an integer of at least ${MIN_WAIT_MS} milliseconds; one call waits at most ${MAX_WAIT_MS}.`)
  return clampWaitMs(result as number)
}

const WAIT_STATES = ['visible', 'hidden', 'attached', 'detached', 'enabled', 'disabled']
/** What expect takes: browser_wait_for's conditions except loadState and time, with state and timeoutMs. */
export const EXPECT_FIELDS = ['text', 'textGone', 'exact', 'target', 'url', 'networkQuietMs', 'ignoreUrls', 'state', 'timeoutMs']

/**
 * One wait condition: text/textGone (shorthand for a text target, Playwright MCP's shape), target,
 * url, loadState, networkQuietMs (+ ignoreUrls) or time (seconds); `expect` takes the subset
 * EXPECT_CONDITIONS. Arguments are already restricted to the accepted keys.
 */
export function parseWaitInput(input: Readonly<Record<string, unknown>>, kind: 'wait_for' | 'expect' = 'wait_for'): WaitInput {
  const subject = kind === 'expect' ? 'expect' : 'browser_wait_for'
  const offered = kind === 'expect' ? EXPECT_CONDITIONS : WAIT_CONDITIONS
  const conditions = offered.filter(key => input[key] != null)
  if (!conditions.length) fail(`${subject} needs one condition: ${offered.join(', ')}.`, true, true)
  if (conditions.length > 1) fail(`${subject} takes one condition, not ${conditions.join(' and ')}.`, true)
  const textKey = input.text != null ? 'text' : input.textGone != null ? 'textGone' : undefined
  let element: SnapshotTarget | undefined
  if (textKey) {
    const text = input[textKey]
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) fail(`${textKey} must be nonempty text of at most 2000 characters.`)
    if (input.exact != null && typeof input.exact !== 'boolean') fail('exact must be true or false.')
    if (textKey === 'textGone' && input.state != null && input.state !== 'hidden' && input.state !== 'detached')
      fail('textGone waits until the text is no longer visible; omit state, or use text with state.', true)
    element = { text: text as string, exact: (input.exact as boolean | undefined) ?? false }
  } else {
    if (input.exact != null) fail('exact goes with text or textGone; in a target use target: {"text": "…", "exact": true}.', true)
    element = target(input.target, 'target')
  }
  const located = parseSnapshotInput({ scope: input.scope, frames: input.frames })
  for (const item of [located.scope, element]) if (item?.name && !item.role) fail('Wait locators require role with name; use target.ref for a discovered element.')
  if (element?.ref && located.frames.length) fail('A target ref already identifies its frame; omit frames.')
  const state = input.state ?? (textKey === 'textGone' ? 'hidden' : 'visible')
  if (!WAIT_STATES.includes(String(state))) fail(`state must be one of ${WAIT_STATES.map(value => JSON.stringify(value)).join(', ')}.`)
  const match = input.match ?? (textKey ? textMatch(String(state)) : 'unique')
  if (!['unique', 'any', 'all'].includes(String(match))) fail('match must be "unique", "any" or "all".')
  if (!element && [input.scope, input.frames, input.state, input.match].some(value => value != null))
    fail('scope, frames, state and match apply to element waits: text, textGone or target.', true)
  if (input.url != null && (typeof input.url !== 'string' || !input.url.trim() || input.url.length > 4000)) fail('url must be a nonempty URL glob, such as "**/checkout".')
  if (input.loadState != null && !['load', 'domcontentloaded', 'networkidle'].includes(String(input.loadState))) fail('loadState must be "load", "domcontentloaded" or "networkidle".')
  const quiet = input.networkQuietMs
  if (quiet != null && (typeof quiet !== 'number' || !Number.isInteger(quiet) || quiet < MIN_NETWORK_QUIET_MS || quiet > MAX_NETWORK_QUIET_MS))
    fail(`networkQuietMs must be an integer from ${MIN_NETWORK_QUIET_MS} to ${MAX_NETWORK_QUIET_MS}: milliseconds without network requests, such as 500.`)
  const ignore = input.ignoreUrls
  if (ignore != null) {
    if (quiet == null) fail('ignoreUrls goes with networkQuietMs: requests to leave out, such as polling endpoints.', true)
    if (!Array.isArray(ignore) || ignore.length < 1 || ignore.length > MAX_IGNORE_URLS || ignore.some(item => typeof item !== 'string' || !item.trim() || item.length > 2000))
      fail(`ignoreUrls must be a list of 1–${MAX_IGNORE_URLS} URL patterns, such as ["**/poll*"] or ["/api/events"].`)
  }
  const time = input.time
  if (time != null && (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > MAX_WAIT_MS / 1000))
    fail(`time must be a number of seconds from 0 to ${MAX_WAIT_MS / 1000}${typeof time === 'number' && time >= 100 ? `: for ${time} milliseconds use {"time": ${time / 1000}}` : ''}; repeat the call to pause longer.`, true)
  const timeoutMs = waitTimeout(input.timeoutMs, time != null ? MAX_WAIT_MS : quiet != null ? Math.max(DEFAULT_WAIT_MS, (quiet as number) + 5_000) : DEFAULT_WAIT_MS)
  if (quiet != null && (quiet as number) >= timeoutMs) fail('timeoutMs must be longer than networkQuietMs, the quiet time the wait has to observe.')
  return {
    target: element,
    scope: located.scope,
    frames: located.frames,
    state: state as WaitState,
    match: match as WaitInput['match'],
    timeoutMs,
    ...(input.url ? { url: input.url as string } : {}),
    ...(input.loadState ? { loadState: input.loadState as WaitInput['loadState'] } : {}),
    ...(quiet != null ? { networkQuietMs: quiet as number, ...(ignore ? { ignoreUrls: ignore as string[] } : {}) } : {}),
    ...(time != null ? { sleepMs: Math.min(Math.round((time as number) * 1000), timeoutMs) } : {}),
  }
}

/** The `expect` of an observed action: browser_wait_for's conditions except loadState and time. */
export function parseExpectation(value: unknown): WaitInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('expect must be an object with one condition, such as {"text": "Saved"}, {"url": "**/done"} or {"networkQuietMs": 500}.', true)
  const fields = Object.fromEntries(Object.entries(value as object).filter(([, item]) => item !== null))
  const unknown = Object.keys(fields).filter(key => !EXPECT_FIELDS.includes(key))
  if (unknown.length) fail(unknownArguments('expect', unknown, fields, EXPECT_FIELDS), true)
  return parseWaitInput(fields, 'expect')
}

/**
 * The arguments a runtime receives for a parsed wait: shorthands become a text target with
 * explicit state and match, and timeoutMs is clamped, so runtimes without the shorthands
 * (before wait-conditions.v1) run text and textGone waits too.
 */
export function waitArguments(wait: WaitInput): Record<string, unknown> {
  return {
    ...(wait.target
      ? { target: wait.target, state: wait.state, match: wait.match, ...(wait.scope ? { scope: wait.scope } : {}), ...(wait.frames.length ? { frames: wait.frames } : {}) }
      : {}),
    ...(wait.url !== undefined ? { url: wait.url } : {}),
    ...(wait.loadState ? { loadState: wait.loadState } : {}),
    ...(wait.networkQuietMs !== undefined ? { networkQuietMs: wait.networkQuietMs, ...(wait.ignoreUrls ? { ignoreUrls: wait.ignoreUrls } : {}) } : {}),
    ...(wait.sleepMs !== undefined ? { time: wait.sleepMs / 1000 } : {}),
    timeoutMs: wait.timeoutMs,
  }
}

/** Whether a call waits for networkQuietMs or time anywhere, which needs a wait-conditions.v1 runtime. */
export function usesWaitConditions(action: string, input: Readonly<Record<string, unknown>>): boolean {
  const uses = (wait: unknown) => !!wait && typeof wait === 'object' && ((wait as Record<string, unknown>).networkQuietMs !== undefined || (wait as Record<string, unknown>).time !== undefined)
  if ((action === 'wait_for' && uses(input)) || uses(input.expect)) return true
  return action === 'batch' && Array.isArray(input.steps) && input.steps.some(step => {
    const stepInput = (step as { input?: Record<string, unknown> } | null)?.input
    return ((step as { action?: unknown }).action === 'wait_for' && uses(stepInput)) || uses(stepInput?.expect)
  })
}

export function parseNavigationExpectation(value: unknown): NavigationExpectation | undefined {
  if (value == null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) fail('expectNavigation must be an object such as {"url": "**/done"} or {}.', true)
  const input = value as Record<string, unknown>
  const unknown = Object.keys(input).filter(key => !['url', 'waitUntil', 'timeoutMs'].includes(key))
  if (unknown.length) fail(`expectNavigation does not take ${unknown.slice(0, 3).map(key => quoted(key, 40)).join(', ')}; it takes url, waitUntil and timeoutMs.`, true)
  if (input.url != null && (typeof input.url !== 'string' || !input.url.trim() || input.url.length > 4000)) fail('expectNavigation url must be a nonempty URL glob.')
  const waitUntil = input.waitUntil ?? 'domcontentloaded'
  if (!['commit', 'domcontentloaded', 'load'].includes(String(waitUntil))) fail('Invalid navigation waitUntil.')
  return { waitUntil: waitUntil as NavigationExpectation['waitUntil'], timeoutMs: timeout(input.timeoutMs), ...(input.url ? { url: input.url as string } : {}) }
}

/** URL globs support * within a path segment and ** across segments; other characters are literal. */
export function navigationUrlMatches(pattern: string | undefined, url: string): boolean {
  if (!pattern) return true
  const source = pattern
    .split(/(\*\*|\*)/)
    .map(part => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${source}$`).test(url)
}

export function parseViewportInput(input: Readonly<Record<string, unknown>>): BrowserViewport | null {
  if (input.reset !== undefined && typeof input.reset !== 'boolean') fail('set_viewport reset must be a boolean.')
  if (input.reset === true) {
    if (input.width !== undefined || input.height !== undefined) fail('set_viewport accepts width/height or reset: true, not both.')
    return null
  }
  const { width, height } = input
  for (const [name, value] of Object.entries({ width, height })) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_VIEWPORT_DIMENSION)
      fail(`set_viewport requires ${name} to be an integer from 1 to ${MAX_VIEWPORT_DIMENSION} CSS pixels, or reset: true without dimensions.`)
  }
  return { width: width as number, height: height as number }
}

export type UploadTarget = { ref?: string; selector?: string; chooserId?: string }
export function parseUploadTarget(input: Readonly<Record<string, unknown>>): UploadTarget {
  const provided = (['ref', 'selector', 'chooserId'] as const).filter(key => input[key] !== undefined)
  if (provided.length !== 1) fail('upload_files requires exactly one of ref, selector, or chooserId.')
  const key = provided[0]!
  const value = input[key]
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) fail(`Invalid ${key}.`)
  if (key === 'ref' && !REF_PATTERN.test(value as string)) fail(REF_FORMAT_PROBLEM)
  if (!Array.isArray(input.fileIds) || input.fileIds.length < 1 || input.fileIds.length > 100 || input.fileIds.some(file => typeof file !== 'string' || !file || file.length > 128))
    fail('upload_files requires 1–100 staged file IDs.')
  return { [key]: value as string }
}

// ---------------------------------------------------------------- preflight

const EXPECT_NEEDS_OBSERVE = 'expect needs observe, for example observe: {"mode": "summary"}: the condition is checked before that post-action observation.'
const EXPECT_ALSO_NEEDS_OBSERVE = 'expect also needs observe, for example observe: {"mode": "summary"}.'

/**
 * Only checks arguments whose validity is independent of browser state, and returns the
 * arguments to dispatch: nulls dropped and waits canonical (see waitArguments). Messages name
 * the argument and the shape it takes; with unknown arguments the first further problem of
 * the rest is reported too, so one correction can fix both (Threadline !733).
 */
export function preflightBrowserInput(action: BrowserInputAction, raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const accepted = acceptedArguments(action)
  const unknown = Object.keys(raw).filter(key => !accepted.includes(key))
  if (unknown.length) {
    let further = ''
    try { checkBrowserInput(action, Object.fromEntries(Object.entries(raw).filter(([key]) => accepted.includes(key)))) }
    catch (error) {
      // A missing condition that every unknown argument's hint says how to give is not repeated.
      if (error instanceof BrowserInputError && !(error.missing && unknown.every(key => argumentHint(action, key, raw[key]))))
        further = ` ${error.message}`
    }
    fail(`${unknownArguments(action, unknown, raw, accepted)}${further}`, true)
  }
  return checkBrowserInput(action, raw)
}

function checkBrowserInput(action: BrowserInputAction, raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const input = normalizeBrowserInput(action, raw)
  if (action === 'create_download' && ['resourceUri', 'resourceUris', 'downloadId', 'fileId'].filter(key => input[key] !== undefined).length !== 1) fail('Provide exactly one of resourceUri, resourceUris (several retained resources) or downloadId (legacy fileId is also accepted), never more than one.')
  if (action === 'runtime_recover' && (input.method !== 'close_tab' || typeof input.approval !== 'string' || !input.approval.trim() || typeof input.operationId !== 'string' || !input.operationId.trim())) fail('Recovery requires an exact operationId, explicit user approval, and method close_tab; never automatically replay the blocked action.')
  // webmcp_call has no default observe here: the runtime adds a summary unless the site annotates the tool readOnly (!737).
  // expect still implies one, as it did when every call had a default observation.
  if (action === 'webmcp_call' && input.expect !== undefined && input.observe === undefined) input.observe = { mode: 'summary' }
  if (input.screenshotId !== undefined) {
    if (typeof input.screenshotId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(input.screenshotId)) fail('screenshotId must be the exact id returned by browser_screenshot.')
    if (!['mouse_click', 'move_mouse', 'scroll', 'drag'].includes(action) || input.ref !== undefined || input.sourceRef !== undefined || (input.x === undefined && input.from === undefined))
      fail('Screenshot coordinates require an explicit point or drag endpoints')
  }
  if (action === 'screenshot') {
    const problem = screenshotInputProblem(input)
    if (problem) fail(problem)
  }
  if (action === 'screenshot' && input.crop !== undefined) {
    const crop = input.crop as Record<string, number>
    if (!crop || !['x', 'y', 'width', 'height'].every(key => Number.isInteger(crop[key]) && crop[key]! >= (key === 'x' || key === 'y' ? 0 : 1)) || input.fullPage === true)
      fail('crop requires nonnegative x/y and positive width/height in viewport CSS pixels; omit fullPage')
  }
  if (action === 'transfer_status' && ['resourceId', 'transferId'].filter(key => input[key] !== undefined).length !== 1) fail('Provide exactly one resourceId or transferId.')
  if (action === 'cancel_transfer') {
    const forms = Number(input.resourceId !== undefined) + Number(input.transferId !== undefined) + Number(input.eventId !== undefined || input.tabId !== undefined)
    if (forms !== 1 || ((input.eventId !== undefined) !== (input.tabId !== undefined))) fail('Provide resourceId, transferId, or both tabId and eventId, exclusively.')
  }
  validateControlInput(action, input)
  if (input.expect !== undefined) {
    // normalizeBrowserInput accepts expect only on observed actions.
    let expected: WaitInput
    try { expected = parseExpectation(input.expect) }
    catch (error) {
      if (error instanceof BrowserInputError && !input.observe) fail(`${error.message} ${EXPECT_ALSO_NEEDS_OBSERVE}`, error.hinted)
      throw error
    }
    if (!input.observe) fail(EXPECT_NEEDS_OBSERVE, true)
    input.expect = waitArguments(expected)
  }
  if (action === 'batch')
    input.steps = (input.steps as { action: BrowserInputAction; input: Record<string, unknown> }[]).map((step, index) => {
      if ((step.action as string) === 'sleep') {
        if (!Number.isInteger(step.input.ms) || (step.input.ms as number) < 1 || (step.input.ms as number) > 5000 || Object.keys(step.input).some(key => key !== 'ms'))
          fail(`steps[${index}] (sleep): a sleep step takes only ms, an integer from 1 to 5000.`, true)
        return step
      }
      try {
        const { tabId: _tabId, ...checked } = preflightBrowserInput(step.action, { ...step.input, tabId: input.tabId })
        return { action: step.action, input: checked }
      } catch (error) {
        if (error instanceof BrowserInputError) fail(`steps[${index}] (${step.action}): ${error.message}`, error.hinted)
        throw error
      }
    })
  const ref = () => {
    if (typeof input.ref !== 'string' || !REF_PATTERN.test(input.ref)) fail(REF_FORMAT_PROBLEM)
  }
  const coordinates = (message: string) => {
    if (!Number.isFinite(Number(input.x)) || !Number.isFinite(Number(input.y))) fail(message)
  }
  if (action === 'set_viewport') parseViewportInput(input)
  if (action === 'read_page') parseSnapshotInput(input)
  if (action === 'wait_for') return { tabId: input.tabId, ...waitArguments(parseWaitInput(input)) }
  if (action === 'mouse_click' || action === 'keyboard') parseNavigationExpectation(input.expectNavigation)
  if (action === 'move_mouse') coordinates('move_mouse requires numeric x and y coordinates.')
  if (action === 'mouse_click') {
    if (input.ref !== undefined && input.target !== undefined) fail('mouse_click accepts one of ref, target or x/y.')
    if (input.ref !== undefined || input.target !== undefined) {
      if (input.x !== undefined || input.y !== undefined) fail('mouse_click accepts one of ref, target or x/y.')
      if (input.ref !== undefined) ref()
      else parseActionTarget(input.target)
    } else if (input.x !== undefined || input.y !== undefined) coordinates('mouse_click by coordinates requires numeric x and y.')
  }
  if (action === 'scroll') {
    if (input.ref !== undefined || input.target !== undefined) {
      if (input.ref !== undefined && input.target !== undefined) fail('scroll accepts ref or target, not both.')
      if (['direction', 'amount', 'x', 'y'].some(key => input[key] !== undefined)) fail('scroll accepts ref or target, or wheel/pointer parameters, not both.')
      if (input.ref !== undefined) ref()
      else parseActionTarget(input.target)
    } else {
      if (!['up', 'down', 'left', 'right'].includes(String(input.direction))) fail('scroll requires ref or target, or direction "up", "down", "left", or "right".')
      if (input.x !== undefined || input.y !== undefined) coordinates('scroll requires numeric x and y when provided.')
    }
  }
  if (action === 'keyboard_type' && input.mode === 'keys') {
    if (String(input.text).length > 500) fail('keyboard_type mode "keys" is limited to 500 characters per call; split the text or use the default insert mode.')
    const delay = Number(input.delayMs ?? 20)
    if (String(input.text).length * delay > 20_000) fail('text.length x delayMs must stay at or below 20000ms; lower delayMs or split the text.')
  }
  if (action === 'keyboard' && (!Array.isArray(input.keys) || input.keys.length > 100 || input.keys.some(key => typeof key !== 'string' || !key || key.length > 40)))
    fail('keyboard keys must be 0–100 key names of at most 40 characters.')
  if (action === 'upload_files') parseUploadTarget(input)
  if (action === 'form_input') {
    const provided = ['value', 'values', 'checked'].filter(key => input[key] !== undefined)
    if (provided.length !== 1) fail('form_input requires exactly one of value, values, or checked.')
    if (provided[0] === 'values' && (!Array.isArray(input.values) || input.values.some(value => typeof value !== 'string'))) fail('form_input values must be an array of strings.')
  }
  if ((action === 'open_tab' || action === 'end_session') && input.session !== undefined && !isBrowserSessionReference(input.session)) fail(BROWSER_SESSION_REFERENCE_PROBLEM)
  if (action === 'create_session') {
    const problem = browserSessionNameProblem(input.name)
    if (problem) fail(problem)
  }
  if ((action === 'open_tab' || action === 'navigate') && input.url !== undefined) {
    if (typeof input.url !== 'string' || input.url.length > 8192) fail('url must be a string of at most 8192 characters.')
    try { validateDocumentURL(input.url) }
    catch (error) { fail(error instanceof Error ? error.message : 'url must be an absolute URL.') }
  }
  return input
}
