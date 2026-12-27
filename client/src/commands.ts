/**
 * The command table: one command per MCP tool of the canonical catalog (shared/browser-tools.ts),
 * named after the tool without browser_, in kebab case, plus a few aliases. Every command
 * also answers to its exact tool name, so text written for MCP clients works as it is.
 */
import { browserTools, isAppOnlyTool, type JsonSchema, type ToolDefinition } from '../../shared/browser-tools'

export type Command = {
  /** The name the command is listed under. */
  name: string
  tool: ToolDefinition
  /** Properties that may be given as positional arguments, in order; an array property last takes the rest. */
  positionals: string[]
  /** Arguments an alias fixes, such as back's direction. */
  preset?: Record<string, unknown>
  /** For an alias: the command it stands for. */
  aliasOf?: string
  /** Not listed (tools only an MCP App or a host uses); still callable by tool name. */
  hidden?: boolean
}

/** Command names that differ from the tool name: browser_session_end ends the *agent* session. */
const NAMES: Record<string, string> = { browser_session_end: 'end-agent-session' }

/** Positional arguments beyond a leading tabId. */
export const POSITIONALS: Record<string, string[]> = {
  browser_open_tab: ['url'],
  browser_navigate: ['tabId', 'url'],
  browser_mouse_click: ['tabId', 'ref'],
  browser_hover: ['tabId', 'ref'],
  browser_scroll: ['tabId', 'ref'],
  browser_form_input: ['tabId', 'ref', 'value'],
  browser_keyboard: ['tabId', 'keys'],
  browser_keyboard_type: ['tabId', 'text'],
  browser_edit_text: ['tabId', 'ref'],
  browser_select_text: ['tabId', 'ref'],
  browser_inspect: ['tabId', 'ref'],
  browser_run_js: ['tabId', 'code'],
  browser_capture_secrets: ['tabId', 'code'],
  browser_history: ['tabId', 'direction'],
  browser_handle_dialog: ['tabId', 'dialogId', 'decision'],
  browser_present: ['tabId', 'mode'],
  browser_tab_lifecycle: ['tabId', 'mode'],
  browser_set_viewport: ['tabId', 'width', 'height'],
  browser_move_mouse: ['tabId', 'x', 'y'],
  browser_webmcp_call: ['tabId', 'name'],
  browser_export_page: ['tabId', 'format'],
  browser_clipboard: ['tabId', 'mode'],
  browser_profile: ['tabId', 'mode'],
  browser_upload_files: ['tabId', 'fileIds'],
  browser_create_session: ['name'],
  browser_end_session: ['session'],
  browser_delete_secrets: ['vaultIds'],
  browser_stop_forward: ['forwardId'],
  browser_retry_download_capture: ['downloadId'],
  browser_runtime_recover: ['operationId'],
}

/** Shorter names for common commands. */
export const ALIASES: Record<string, { tool: string; preset?: Record<string, unknown>; positionals?: string[] }> = {
  tabs: { tool: 'browser_list_tabs' },
  open: { tool: 'browser_open_tab' },
  close: { tool: 'browser_close_tab' },
  read: { tool: 'browser_read_page' },
  click: { tool: 'browser_mouse_click' },
  type: { tool: 'browser_keyboard_type' },
  press: { tool: 'browser_keyboard' },
  fill: { tool: 'browser_form_input' },
  js: { tool: 'browser_run_js' },
  wait: { tool: 'browser_wait_for' },
  back: { tool: 'browser_history', preset: { direction: 'back' }, positionals: ['tabId'] },
  forward: { tool: 'browser_history', preset: { direction: 'forward' }, positionals: ['tabId'] },
  reload: { tool: 'browser_history', preset: { direction: 'reload' }, positionals: ['tabId'] },
  health: { tool: 'browser_runtime_health' },
  sessions: { tool: 'browser_list_sessions' },
  downloads: { tool: 'browser_list_downloads' },
}

export const commandName = (tool: string) => NAMES[tool] ?? tool.replace(/^browser_/, '').replaceAll('_', '-')

export type Catalog = { commands: Command[]; byName: Map<string, Command>; byTool: Map<string, Command> }

export function buildCatalog(tools: ToolDefinition[] = browserTools()): Catalog {
  const commands: Command[] = []
  const byName = new Map<string, Command>(), byTool = new Map<string, Command>()
  const known = (tool: ToolDefinition, names: string[]) => names.filter(name => Object.hasOwn(tool.inputSchema.properties, name))
  for (const tool of tools) {
    const leading = Object.hasOwn(tool.inputSchema.properties, 'tabId') ? ['tabId'] : []
    const command: Command = {
      name: commandName(tool.name),
      tool,
      positionals: known(tool, POSITIONALS[tool.name] ?? leading),
      // The live-view ticket is for the MCP App alone; ending the agent session is useful from a shell.
      ...(isAppOnlyTool(tool) && tool.name !== 'browser_session_end' ? { hidden: true } : {}),
    }
    commands.push(command)
    byTool.set(tool.name, command)
    for (const name of [command.name, tool.name, tool.name.replace(/^browser_/, '')]) byName.set(name, command)
  }
  for (const [alias, spec] of Object.entries(ALIASES)) {
    const target = byTool.get(spec.tool)
    if (!target || byName.has(alias)) continue
    const command: Command = { name: alias, tool: target.tool, positionals: spec.positionals ? known(target.tool, spec.positionals) : target.positionals, preset: spec.preset, aliasOf: target.name }
    byName.set(alias, command)
  }
  return { commands, byName, byTool }
}

/** Aliases of a command, for listings. */
export const aliasesOf = (command: Command) => Object.entries(ALIASES).filter(([, spec]) => spec.tool === command.tool.name).map(([alias]) => alias)

/** The schema of one argument of a tool. */
export const propertyOf = (tool: ToolDefinition, name: string): JsonSchema | undefined =>
  Object.hasOwn(tool.inputSchema.properties, name) ? tool.inputSchema.properties[name] : undefined
