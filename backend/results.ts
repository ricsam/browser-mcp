import { BROWSER_RECOVERY } from '../shared/browser-input'
import { RUNTIME_TAB_KEY, NEW_RUNTIME_TABS_KEY } from '../shared/protocol'
import type { ReceiptOutcome } from './receipts'

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string; size?: number; description?: string; title?: string }
export type CallToolResult = { content: ContentBlock[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta: Record<string, unknown> }

export const OUTCOME_KEY = 'dev.r5d/outcome'

/** Only explicit reserved runtime-id fields are interpreted as tab references. */
export function runtimeTabIdsIn(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) runtimeTabIdsIn(item, into)
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === RUNTIME_TAB_KEY && typeof item === 'string') into.add(item)
      else if (key === NEW_RUNTIME_TABS_KEY && Array.isArray(item)) {
        for (const id of item) if (typeof id === 'string') into.add(id)
      } else runtimeTabIdsIn(item, into)
    }
  }
  return into
}

/**
 * Runtime-internal tab ownership. Runtimes up to 0.3.20 include it in tab info:
 * the opening session's relay scope key, with its browser, credential, session
 * and runtime instance IDs. Agents get the relative `owner` view instead.
 */
const RUNTIME_TAB_OWNER_KEY = 'ownerSessionId'
/** Opaque JSON copy of a dialog-blocked action's result (browser_handle_dialog). */
const ORIGINAL_ACTION_KEY = 'originalActionJson'

/**
 * browser_list_secrets of runtimes up to 0.3.25 (!839): each vault named its tab `tabId` with the
 * runtime's own tab ID, which rewriteTabIds leaves alone below the result's top level. Vault metadata
 * is the runtime's own, never page data, so that field is read as RUNTIME_TAB_KEY, the name newer
 * runtimes give it, in place; rewriteTabIds then shows the public tabId.
 */
export function runtimeVaultTabs(result: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(result.vaults)) return result
  const vaults = result.vaults.map(vault => {
    if (!vault || typeof vault !== 'object' || Array.isArray(vault) || typeof vault.tabId !== 'string' || Object.hasOwn(vault, RUNTIME_TAB_KEY)) return vault
    return Object.fromEntries(Object.entries(vault).map(([key, item]) => [key === 'tabId' ? RUNTIME_TAB_KEY : key, item]))
  })
  return { ...result, vaults }
}

/**
 * Public form of a runtime result: reserved runtime tab IDs become public IDs and
 * runtime-internal tab ownership is dropped, wherever the runtime structured the
 * result. Page-controlled trees arrive as opaque JSON strings and are not interpreted.
 */
export function rewriteTabIds(value: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map(item => rewriteTabIds(item, ids))
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === RUNTIME_TAB_OWNER_KEY) continue
    if (key === RUNTIME_TAB_KEY && typeof item === 'string') output.tabId = ids.get(item) ?? null
    else if (key === NEW_RUNTIME_TABS_KEY && Array.isArray(item)) output.newTabIds = item.map(id => ids.get(String(id))).filter(Boolean)
    else if (key === ORIGINAL_ACTION_KEY && typeof item === 'string') output[key] = withoutOriginalActionOwner(item)
    else output[key] = rewriteTabIds(item, ids)
  }
  return output
}

/**
 * originalActionJson holds the blocked action's own result, which may contain
 * page-controlled trees (a script's return value). Only the tab info that navigate,
 * history and open_tab put at `result.tab` loses its runtime-internal owner;
 * nothing else is interpreted.
 */
function withoutOriginalActionOwner(json: string): string {
  let action: unknown
  try { action = JSON.parse(json) } catch { return json }
  const tab = (action as { result?: { tab?: unknown } } | null)?.result?.tab
  if (!tab || typeof tab !== 'object' || !Object.hasOwn(tab, RUNTIME_TAB_OWNER_KEY)) return json
  delete (tab as Record<string, unknown>)[RUNTIME_TAB_OWNER_KEY]
  return JSON.stringify(action)
}

/**
 * The tab info at `result.tab` of originalActionJson, when it is the given runtime tab's, with
 * `fields` (its public tabId, retention and owner) in place of the runtime's (!792). Like
 * withoutOriginalActionOwner, nothing else in the opaque JSON is interpreted.
 */
export function presentOriginalActionTab(json: string, runtimeTabId: string, fields: Record<string, unknown>): string {
  let action: unknown
  try { action = JSON.parse(json) } catch { return json }
  const tab = (action as { result?: { tab?: unknown } } | null)?.result?.tab
  if (!tab || typeof tab !== 'object' || Array.isArray(tab) || (tab as { tabId?: unknown }).tabId !== runtimeTabId) return json
  Object.assign(tab, fields)
  return JSON.stringify(action)
}

const json = (value: unknown) => JSON.stringify(value)

/**
 * Page-controlled values reach the server as opaque JSON text (cli/src/runtime/relay.ts wireResult):
 * a WebMCP tool's output, a script's result, and a WebMCP tool's inputSchema and annotations, so that
 * rewriteTabIds never interprets reserved tab-ID names inside them. For display, after the tab IDs
 * are rewritten, the text is parsed back into the value at the same place in the result (!737, !738).
 * Nothing in the value is interpreted, it never reaches the result's top level, and text that does
 * not parse stays as it was.
 */
export function restorePageValues(action: string, payload: Record<string, unknown>): Record<string, unknown> {
  const restore = (value: Record<string, unknown>, keys: readonly string[]) => {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      const name = key.endsWith('Json') ? key.slice(0, -4) : undefined
      if (name && keys.includes(name) && typeof item === 'string' && !Object.hasOwn(value, name)) {
        try { output[name] = JSON.parse(item); continue } catch { /* keep the text */ }
      }
      output[key] = item
    }
    return output
  }
  if (action === 'webmcp_call') return restore(payload, ['output'])
  if (action === 'run_js') return restore(payload, ['result'])
  if (action === 'webmcp_list' && Array.isArray(payload.tools))
    return { ...payload, tools: payload.tools.map(tool => tool && typeof tool === 'object' && !Array.isArray(tool) ? restore(tool as Record<string, unknown>, ['inputSchema', 'annotations']) : tool) }
  return payload
}

/**
 * Text a page-controlled value stands for, shown verbatim in its own content block instead of
 * escaped inside the result's JSON: a script's string result, and a WebMCP tool's string output or
 * single text content block (MCP's {content: [{type: "text", text}]}) (!737, !738).
 */
function directText(action: string, payload: Record<string, unknown>): { key: string; text: string } | undefined {
  const key = action === 'webmcp_call' ? 'output' : action === 'run_js' ? 'result' : undefined
  if (!key) return undefined
  const value = payload[key]
  if (typeof value === 'string') return value ? { key, text: value } : undefined
  if (key !== 'output' || !value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { content, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).some(name => name !== 'isError' || rest.isError !== false) || !Array.isArray(content) || content.length !== 1) return undefined
  const block = content[0] as Record<string, unknown> | null
  if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string' || !block.text || Object.keys(block).some(name => name !== 'type' && name !== 'text')) return undefined
  return { key, text: block.text }
}

/** Model-visible content: compact JSON, with outlines and page-controlled text as their own text blocks. */
export function contentFor(action: string, payload: Record<string, unknown>, extra: ContentBlock[] = []): ContentBlock[] {
  if (action === 'read_page' && typeof payload.text === 'string') {
    const { text, ...meta } = payload
    return [{ type: 'text', text: json(meta) }, ...(text ? [{ type: 'text' as const, text }] : []), ...extra]
  }
  const direct = directText(action, payload)
  if (direct) {
    const { [direct.key]: _shownBelow, ...meta } = payload
    return [...extra.filter(block => block.type === 'image'), { type: 'text', text: json(meta) }, { type: 'text', text: direct.text }, ...extra.filter(block => block.type !== 'image')]
  }
  return [...extra.filter(block => block.type === 'image'), { type: 'text', text: json(payload) }, ...extra.filter(block => block.type !== 'image')]
}

export function completedResult(action: string, payload: Record<string, unknown>, extra: ContentBlock[] = [], isError = false): CallToolResult {
  return { content: contentFor(action, payload, extra), structuredContent: payload, ...(isError ? { isError: true } : {}), _meta: { [OUTCOME_KEY]: 'completed' satisfies ReceiptOutcome } }
}

export function rejectedResult(code: string, message: string, details: Record<string, unknown> = {}): CallToolResult {
  const payload = { rejectedBeforeAdmission: true, code, error: message, ...details }
  return { content: [{ type: 'text', text: json(payload) }], structuredContent: payload, isError: true, _meta: { [OUTCOME_KEY]: 'rejected_before_admission' satisfies ReceiptOutcome } }
}

export function unknownOutcomeResult(code: string, message: string, details: Record<string, unknown> = {}): CallToolResult {
  const recovery = /transfer|resource|grant|capability|data_authorization/.test(code)
    ? 'Inspect browser_transfer_status using the existing transferId or resourceId. Reissue a grant only for retained bytes when appropriate; do not repeat the website action or script. Use browser_runtime_health if the runtime is unavailable.'
    : /timeout|disconnect|executor|restart|runtime/.test(code)
      ? 'Call browser_runtime_health after reconnecting if necessary. Do not replay this operation; request explicit user-approved recovery if it remains quarantined.'
      : BROWSER_RECOVERY
  const payload = { outcome: 'unknown', code, error: message, retrySafe: false, recovery, ...details }
  return { content: [{ type: 'text', text: json(payload) }], structuredContent: payload, isError: true, _meta: { [OUTCOME_KEY]: 'unknown' satisfies ReceiptOutcome } }
}

export function outcomeOf(result: CallToolResult): ReceiptOutcome {
  const value = result._meta?.[OUTCOME_KEY]
  return value === 'unknown' || value === 'rejected_before_admission' ? value : 'completed'
}
