/** Native-only Browser MCP protocol. Control carries metadata; bulk uses separate channels. */
export const CONTROL_PROTOCOL = 3
export const MAX_CONTROL_FRAME_BYTES = 2 * 1024 * 1024
export const MAX_RESULT_JSON_BYTES = 1_800_000
/** Bounded previews only. Native files use independently quota-limited streaming grants. */
export const MAX_BLOB_BYTES = 20 * 1024 * 1024
/** Longest side of a delivered screenshot in pixels: the runtime scales larger captures down to fit. */
export const MAX_IMAGE_DIMENSION = 2000
export const MAX_IMAGE_BASE64_BYTES = 5 * 1024 * 1024
/**
 * Longest side of a screenshot delivered as a file (`deliver` file or both), in pixels. Files are
 * captured at the tab's device pixel ratio (full resolution) and scaled down only beyond this.
 * Their bytes are bounded by MAX_BLOB_BYTES.
 */
export const MAX_SCREENSHOT_FILE_DIMENSION = 8192
export const CAPABILITIES = {
  browserControls: 'browser-controls.v1', screenshotIds: 'screenshot-ids.v1',
  transfers: 'native-transfers.v1', webmcp: 'webmcp.page-context.v1',
  clipboard: 'clipboard.native.v1', liveView: 'live-view.v1', liveControl: 'live-control.v1',
  /** Takeover: the user's back, forward and reload (`navigate` input), showing the tab in its window (`show`), and passkey prompts as dialogs. */
  liveNavigate: 'live-navigate.v1',
  /** Takeover Fit (!805): `control` frames carry the size a viewer lays the takeover's tabs out at (`viewport`), over the agent's own viewport, until the takeover ends. */
  liveFit: 'live-fit.v1',
  secrets: 'secrets.v1', forwarding: 'forwarding.v1', runtimeQueue: 'runtime-queue.v1',
  /** Isolated browser sessions: one Chrome per named session, `open_tab` `session`, and `browserSession` on tabs. */
  browserSessions: 'browser-sessions.v1',
  /** Compact `read_page` outlines: `interactive` (alias `filter: "interactive"`) and opt-in `boxes`. */
  outlineViews: 'outline-views.v1',
  /** `webmcp_call` by `name`, resolved in the tab's current document, and refusals for unknown, ambiguous or stale tools. */
  webmcpCallByName: 'webmcp.call-by-name.v1',
  /** `run_js` `intent: "read"`: the script's failures are reported like an observation's. */
  runJsRead: 'run-js-read.v1',
  /** Action `target` locators and DOM-backed refs (`d12`, `f1d3`) for read_page matches the outline does not represent (!734). */
  actionTargets: 'action-targets.v1',
  /** `screenshot` captures one element (`ref`, `selector`) and delivers files (`deliver` file or both, blob role `screenshot_file`). */
  screenshotDelivery: 'screenshot-delivery.v1',
  /** Waits for networkQuietMs (+ ignoreUrls) and time (Threadline !732). Text shorthands need no capability: the server sends them as targets. */
  waitConditions: 'wait-conditions.v1',
  /**
   * HTTP sign-ins (Threadline !799): a server's Basic or Digest challenge is a dialog of type
   * http_auth, handle_dialog signs in with vault values (vaultId, names, expectedOrigin), and a
   * takeover's viewer answers it with what the user typed (`dialog` input with username and password).
   */
  httpAuth: 'http-auth-dialogs.v1',
  /**
   * Read-only scopes: a command whose scope has `readOnly: true` (a read-only MCP token's) may only
   * list tabs and read pages, and reads a tab without making it its session's own, so other agent
   * sessions keep using it. Tabs another session owns are refused as for any scope.
   */
  readOnlyScopes: 'read-only-scopes.v1',
} as const
export type Capability = (typeof CAPABILITIES)[keyof typeof CAPABILITIES]
export const OPERATIONS = [
  'list_tabs', 'open_tab', 'close_tab', 'navigate', 'history', 'present', 'set_viewport',
  'read_page', 'screenshot', 'inspect', 'capabilities',
  'mouse_click', 'move_mouse', 'hover', 'drag', 'scroll', 'form_input', 'keyboard', 'keyboard_type', 'select_text', 'edit_text', 'batch',
  'wait_for', 'events', 'handle_dialog', 'diagnostics', 'run_js',
  'upload_files', 'list_downloads', 'cancel_transfer', 'export_page', 'clipboard',
  'webmcp_list', 'webmcp_call',
  'create_upload', 'create_download', 'retry_download_capture', 'transfer_status', 'runtime_health', 'runtime_recover',
  'capture_secrets', 'list_secrets', 'delete_secrets', 'create_secret_export',
  'authorize_data', 'session_end', 'release_tab', 'forward.start', 'forward.stop',
  'create_session', 'list_sessions', 'end_session',
  /** browser_profile and browser_performance_metrics (cli/src/profiling): runtimes that list them run them. */
  'profile', 'performance_metrics',
] as const
export type Operation = (typeof OPERATIONS)[number]
export const isOperation = (value: unknown): value is Operation => typeof value === 'string' && (OPERATIONS as readonly string[]).includes(value)
/** Authenticated server-derived authority, never supplied directly by a tool caller. */
export type RuntimeScope = { browserId: string; tokenId: string; sessionKey: string; instanceId: string; readOnly?: true }
export type AuthFrame = { type: 'auth'; token: string; client: ClientHello }
export type ClientHello = {
  protocol: number; version: string; instanceId: string
  operations: string[]; capabilities: string[]; liveView?: { enabled: boolean }
}
export type ReadyFrame = { type: 'ready'; browserId: string; protocol: number; credentialEpoch: number; limits?: { maxControlFrameBytes: number; maxResultJsonBytes: number; maxBlobBytes: number } }
export type CommandFrame = {
  type: 'command'; id: string; op: Operation; args: Record<string, unknown>; timeoutMs: number; scope: RuntimeScope
  /** Total caller deadline (epoch ms). Queue waiting consumes this budget; delivery grace does not extend it. */
  deadlineAt?: number
  /** Maximum queue residence, capped at 5 seconds by the server/runtime. */
  queueWaitMs?: number
  /** Ask the originating server to revalidate authority at the FIFO head. */
  revalidate?: boolean
}
export type DispatchCheckFrame = { type: 'dispatch_check'; id: string }
export type DispatchReadyFrame = { type: 'dispatch_ready'; id: string; allowed: boolean }
/** `screenshot` is an image for the model; `screenshot_file` a screenshot delivered as a file (a retained resource with a link, like exports and artifacts). */
export type BlobRef = { blobId: string; role: 'screenshot' | 'screenshot_file' | 'export' | 'artifact'; name: string; mimeType: string; size: number; sha256: string }
export type Outcome = 'completed' | 'not_dispatched' | 'failed' | 'unknown'
export type ResultFrame =
  | { type: 'result'; id: string; ok: true; result: Record<string, unknown>; blobs?: BlobRef[]; outcome?: 'completed' | 'unknown' }
  | { type: 'result'; id: string; ok: false; error: { code: string; message: string }; outcome: Exclude<Outcome, 'completed'>; result?: Record<string, unknown> }
export type EventFrame =
  | { type: 'event'; event: 'tab_closed'; tabId: string }
  | { type: 'event'; event: 'live_state'; state: LiveState; runtimeTabId?: string; detail?: string }
  | { type: 'event'; event: 'live_settings'; enabled: boolean }
  /** Takeover: a JavaScript dialog or passkey prompt opened (or closed: null) in the tab the user controls. */
  | { type: 'event'; event: 'live_dialog'; runtimeTabId: string; dialog: LiveDialog | null }
  /**
   * Takeover: the tabs the user controls (the tab handed over first, then pages it opened, in order),
   * the one input goes to and that streams, and whether an agent action begun before the takeover
   * still runs there (input waits for it). Full state, sent on every change.
   */
  | { type: 'event'; event: 'live_control_state'; runtimeTabId: string; tabs: string[]; current: string; busy: boolean }
  /** Takeover: the runtime can no longer let the user control this tab (it closed). */
  | { type: 'event'; event: 'live_control_lost'; runtimeTabId: string; reason: 'tab_closed' | 'unavailable' }
export type LiveState = 'disabled' | 'idle' | 'starting' | 'streaming' | 'not_visible' | 'blocked' | 'stopped'
/**
 * A dialog Chrome draws outside the page of the tab the user controls: a JavaScript dialog
 * (its message and a prompt's default value are page text), a passkey prompt (`passkey`:
 * `request` says whether the page asked to sign in with a passkey or to create one, `origin`
 * is the tab's origin; `message` is empty), or an HTTP sign-in (`http_auth`, !799: `origin`
 * is the server that asks, `realm` its own text, `scheme` basic or digest, `frame` whether an
 * iframe asks, `attempt` counts rejected credentials; `message` is empty).
 */
export type LiveDialog = {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'passkey' | 'http_auth'
  message: string; defaultValue?: string; request?: 'get' | 'create'; origin?: string
  realm?: string; scheme?: 'basic' | 'digest'; frame?: 'main' | 'iframe'; attempt?: number
}
export type WatchFrame = { type: 'watch'; active: boolean; followTabId?: string; viewers?: number }
/**
 * Takeover (live-control.v1): the user controls `runtimeTabId` through live view. While active the
 * runtime refuses agent operations on that tab and on pages it opens, keeps the stream on them and
 * accepts `input` frames for the current one. With live-fit.v1, `viewport` is the size (CSS pixels)
 * a viewer's Fit asks the takeover's tabs to be laid out at; without it they have their own size
 * (an agent's viewport, or the window's).
 */
export type ControlFrame = { type: 'control'; active: true; runtimeTabId: string; viewport?: TakeoverViewport } | { type: 'control'; active: false }
/** A takeover's Fit size in CSS pixels: integers within browser_set_viewport's bounds (see `sanitizeTakeoverViewport`). */
export type TakeoverViewport = { width: number; height: number }
/** One validated user input event for the controlled tab (see `LiveInputEvent` in backend/live-wire.ts). */
export type InputFrame = { type: 'input'; runtimeTabId: string; event: Record<string, unknown> }
/**
 * Heartbeats both ways. A runtime answers a ping with a pong right away, after the frames that came
 * before it, so the server also pings to learn that the runtime has handled the frames it sent
 * before the ping and reported what they changed (a takeover's state and an open dialog, !803).
 */
export type PingFrame = { type: 'ping' }
export type PongFrame = { type: 'pong' }
export type ServerToRuntime = ReadyFrame | CommandFrame | DispatchReadyFrame | WatchFrame | ControlFrame | InputFrame | PingFrame | PongFrame | { type: 'cancel'; id: string; reason?: 'deadline' | 'caller' }
export type RuntimeToServer = AuthFrame | ResultFrame | DispatchCheckFrame | EventFrame | PingFrame | PongFrame
export const RUNTIME_TAB_KEY = 'runtimeTabId'
export const NEW_RUNTIME_TABS_KEY = 'newRuntimeTabIds'
