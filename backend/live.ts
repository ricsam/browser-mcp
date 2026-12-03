/**
 * Live-view relay (browser-mcp#1): view tickets, the runtime media socket and
 * viewer fan-out, plus takeover (Threadline !658).
 *
 * Process-local, like the command broker: the deployment is restricted to one
 * replica. The relay only forwards bytes. It never decodes, transcodes, stores
 * or logs frames, events or user input, and nothing here can issue agent
 * browser commands.
 *
 * - `issueTicket` mints a short-lived (≤ 60 s to connect), single-use
 *   live-view ticket bound to one browser (and optionally one Chrome tab).
 *   Only its SHA-256 hash is kept in memory.
 * - Viewers connect to `/ws/watch` from any origin (MCP Apps run on host
 *   sandbox origins) and present the ticket in their first message. No cookies
 *   or other ambient authority are read.
 * - The runtime connects to `/ws/browser/media` and authenticates with its
 *   `br_` connection token in the first message.
 * - The runtime is told to stream (`watch` frames on the control socket)
 *   only while at least one viewer is admitted, and to stop as soon as the
 *   last one leaves. Issuers are revalidated periodically; revocation ends the
 *   viewer sessions.
 * - Takeover: a viewer (or the agent, through `browser_takeover`) can give the
 *   user control of the streamed tab, when the runtime advertises
 *   `live-control.v1` and live view is enabled locally. The relay keeps one
 *   controlled tab per browser, tells the runtime with `control` frames on the
 *   control socket (the runtime then refuses agent operations on that tab) and
 *   forwards the user's validated `input` there. Pages the controlled tab opens
 *   (sign-in pop-ups) join the takeover, as the runtime reports: the stream and
 *   input follow the newest and return to the opener when it closes. The agent
 *   asks for control back with `reclaimControl`.
 * - Fit (live-fit.v1, !805): a viewer that can act in the takeover may send its
 *   stage size; the latest such request wins and travels in the control frame
 *   (`viewport`), and the runtime lays the takeover's tabs out at it, over the
 *   agent's own viewport, until the takeover ends (see updateFit).
 */
import { createHash, randomBytes } from 'node:crypto'
import type { ServerWebSocket } from 'bun'
import { CAPABILITIES, type ClientHello, type ControlFrame, type EventFrame, type InputFrame, type LiveDialog, type LiveState, type PingFrame, type TakeoverViewport, type WatchFrame } from '../shared/protocol'
import { isLiveRelease, isRuntimeTabId, isDetailCode, isLiveState, MAX_CONTROL_TABS, MAX_LIVE_FRAME_BYTES, MAX_LIVE_TEXT_BYTES, parseLiveFrameHeader, sanitizeLiveDialog, sanitizeLiveEvent, sanitizeLiveInput, sanitizeTakeoverViewport, takeoverReason, type ControlEndReason, type ViewerControl, type ViewerState, type ViewerStatus } from './live-wire'
import { TakeoverError } from './watch'
export { TakeoverError }

export type LiveIssuer = { kind: 'mcp'; tokenId: string } | { kind: 'dashboard'; userId: string; sessionId: string }
export type LiveDeps = {
  publicUrl: URL
  /** `br_` connection tokens, for the media socket. */
  authenticateConnectionToken(token: string): Promise<{ browserId: string } | null>
  /** Send a watch frame over the browser's control socket. False when it is not connected. */
  sendWatch(browserId: string, frame: WatchFrame): boolean
  /**
   * Send a takeover control or input frame, or a ping, over the browser's control socket. False when it
   * is not connected. The runtime answers a ping after the frames sent before it (onRuntimePong).
   */
  sendRuntime(browserId: string, frame: ControlFrame | InputFrame | PingFrame): boolean
  /** Periodic revalidation: MCP token not revoked/expired, dashboard session still valid. */
  issuerValid(issuer: LiveIssuer): Promise<boolean>
  /**
   * Metadata-only audit of watch sessions (viewer count crossing zero) and takeovers: `start:<who>`
   * (`agent`, `viewer-dashboard` or `viewer-mcp`) and `stop:<ControlEndReason>`. Never content or input.
   */
  audit(browserId: string, tool: 'live_view' | 'live_takeover', status: string): Promise<void>
  limits?: Partial<LiveLimits>
}
export type LiveLimits = {
  /** Time a ticket may be used to connect. Capped at 60 s. */
  ticketTtlMs: number
  maxTicketsPerBrowser: number
  maxTickets: number
  maxViewersPerBrowser: number
  maxViewers: number
  maxMediaSockets: number
  /** Sockets that have not authenticated yet. */
  maxPendingSockets: number
  authTimeoutMs: number
  /** A viewer that sends nothing (not even a ping) for this long is closed. */
  viewerIdleMs: number
  /** A media socket that sends nothing (frames, events or pings) for this long is closed. */
  mediaIdleMs: number
  /** Issuer and media-token revalidation interval. */
  revalidateMs: number
  maxFrameBytes: number
  maxFramesPerSecond: number
  maxEventsPerSecond: number
  /** Per-viewer bounded buffer: frames and events waiting for socket capacity (oldest dropped). */
  viewerQueueFrames: number
  viewerQueueEvents: number
  viewerQueueBytes: number
  /** Queue instead of sending while the socket's own buffer exceeds this. */
  viewerHighWaterBytes: number
  /** Takeover: user input events relayed per second per browser; the excess is dropped (key/button releases get twice the room). */
  maxInputPerSecond: number
  /** Takeover: control requests (take, release, keep) handled per browser per `controlWindowMs`; the excess is ignored. Every take and release writes an audit row to the shared database. */
  maxControlRequests: number
  controlWindowMs: number
  /** Takeover: after the agent asks for control back, it returns after this long without user input. */
  reclaimIdleMs: number
  /** Takeover: an unanswered request for control is granted after this long without any viewer (so a reload or reconnect does not grant it). */
  reclaimNoViewerMs: number
  /** Takeover: concurrent agent waits per browser. */
  maxControlWaiters: number
  /**
   * Takeover: how long browser_takeover waits at most for the runtime to report the tab it hands over
   * (its control state, and a dialog already open there) before it answers (!803). A runtime answers
   * within one round trip; this bounds one that does not.
   */
  takeoverReportMs: number
  /**
   * Takeover Fit (live-fit.v1): when the viewer whose size the tab is laid out at leaves and no other
   * viewer asks for Fit, the size stays this long, so a viewer that reloads or reconnects (a phone back
   * from another app) does not make the page lay itself out twice.
   */
  fitGraceMs: number
  /** Takeover Fit: at most one size change per this long goes to the runtime (each lays the page out again); the newest waits. */
  fitIntervalMs: number
}
export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  ticketTtlMs: 60_000,
  maxTicketsPerBrowser: 16,
  maxTickets: 10_000,
  maxViewersPerBrowser: 5,
  maxViewers: 250,
  maxMediaSockets: 1_000,
  maxPendingSockets: 500,
  authTimeoutMs: 5_000,
  viewerIdleMs: 60_000,
  mediaIdleMs: 60_000,
  revalidateMs: 30_000,
  maxFrameBytes: MAX_LIVE_FRAME_BYTES,
  maxFramesPerSecond: 15,
  maxEventsPerSecond: 60,
  viewerQueueFrames: 2,
  viewerQueueEvents: 64,
  viewerQueueBytes: 4 * 1024 * 1024,
  viewerHighWaterBytes: 512 * 1024,
  maxInputPerSecond: 240,
  maxControlRequests: 5,
  controlWindowMs: 10_000,
  reclaimIdleMs: 20_000,
  reclaimNoViewerMs: 10_000,
  maxControlWaiters: 32,
  takeoverReportMs: 1_000,
  fitGraceMs: 10_000,
  fitIntervalMs: 250,
}

/** Close codes on the live sockets (4xxx are application codes). */
export const LIVE_CLOSE = {
  invalid: 4400,
  unauthorized: 4401,
  idle: 4408,
  controlRequired: 4409,
  ended: 4410,
  tooMany: 4429,
  replaced: 4001,
} as const

export type LiveSocketData = {
  kind: 'media' | 'viewer'
  id: string
  openedAt: number
  lastSeen: number
  authenticating?: boolean
  authenticated?: boolean
  browserId?: string
  deadline?: ReturnType<typeof setTimeout>
  /** Media only: the connection token, kept in memory for periodic revalidation (as the control socket does). */
  token?: string
}
type LiveSocket = ServerWebSocket<LiveSocketData>
type Upgrader = { upgrade(request: Request, options: { data: LiveSocketData }): boolean }

export type LiveStatus = { optedIn: boolean; capable: boolean; viewers: number; streaming: boolean; state: LiveState; controlCapable: boolean; takeover: boolean }
/** Takeover state of one tab, as the agent's tools report it. Times are ISO 8601. */
export type TakeoverStatus = {
  /** Who may operate the tab now. */
  controller: 'agent' | 'user'
  /** Present while the user controls this tab. */
  takeover?: {
    by: 'user' | 'agent'
    since: string
    reason?: string
    lastInputAt: string
    /** Pages the controlled tab opened during the takeover (sign-in pop-ups); the user controls them too. */
    openedTabs: number
    /** The page shows a JavaScript dialog, a passkey prompt or an HTTP sign-in; the user can answer the dialog or sign-in, or cancel the prompt, in live view. */
    dialogOpen: boolean
    /** The dialog is a passkey prompt: only the user can complete it, at the computer that runs the browser, or cancel it. */
    passkeyPromptOpen: boolean
    /** The dialog is a site's HTTP sign-in (!799): the user signs in, or cancels it, in live view. */
    httpAuthOpen: boolean
    /** An agent action begun before the takeover still runs in the tab; the user can act in it once it finishes. */
    agentActionRunning: boolean
    /** The agent asked for control back; it returns after `returnsAfterIdleMs` without user input unless the user keeps it. */
    reclaim?: { requestedAt: string; reason?: string; returnsAfterIdleMs: number }
  }
  /** The user declined the agent's latest request for control (and keeps it). */
  reclaimDeclinedAt?: string
  /** The user controls a different tab of this browser. */
  userControlsOtherTab?: true
  /** How the most recent takeover of this tab ended. */
  lastEnded?: { reason: ControlEndReason; at: string }
  /** Viewers that can show this tab now. */
  viewers: number
  /** Too many agents wait on this browser: this wait returned at once. */
  waitLimited?: true
  liveView: LiveStatus
}
export interface LiveRelay {
  readonly limits: LiveLimits
  issueTicket(input: { browserId: string; issuer: LiveIssuer; runtimeTabId?: string }): { ticket: string; expiresAt: string; relayUrl: string }
  /** Bun.serve upgrade helpers; each sets ws.data.kind to 'media' or 'viewer'. Undefined on success. */
  upgradeMedia(request: Request, server: Upgrader): Response | undefined
  upgradeViewer(request: Request, server: Upgrader): Response | undefined
  websocket: {
    open(ws: LiveSocket): void
    message(ws: LiveSocket, data: string | Buffer | Uint8Array | ArrayBuffer): void
    close(ws: LiveSocket, code?: number, reason?: string): void
    drain(ws: LiveSocket): void
  }
  onRuntimeHello(browserId: string, hello: ClientHello | undefined, binding: { instanceId: string; credentialEpoch: number; token: string }): void
  onRuntimeEvent(browserId: string, event: EventFrame): void
  /** The browser's runtime answered a ping on its current control connection. */
  onRuntimePong(browserId: string): void
  onRuntimeDisconnected(browserId: string): void
  /** The Chrome tab the agent most recently acted on. Ignored for other tabs while the user controls one. */
  followTab(browserId: string, runtimeTabId: string): void
  status(browserId: string): LiveStatus
  /** Token rotation/revocation/browser deletion: drop tickets, end viewers, media and takeover. */
  revokeBrowser(browserId: string): void
  /** An MCP token was revoked or a dashboard session ended: drop its tickets and end its viewers now (periodic revalidation is the backstop). */
  revokeIssuer(issuer: LiveIssuer): void
  /** Takeover state of one tab. */
  takeoverStatus(browserId: string, runtimeTabId: string): TakeoverStatus
  /**
   * The agent hands the tab to the user. Rejects with TakeoverError when the runtime or live view cannot
   * do it. Resolves once the runtime has reported the tab (a dialog open in it included), within about
   * a second (`takeoverReportMs`).
   */
  giveControl(browserId: string, runtimeTabId: string, reason?: string): Promise<TakeoverStatus>
  /** The agent asks for the tab back: the user decides, or stays idle; with no viewer at all it returns after a short grace. */
  reclaimControl(browserId: string, runtimeTabId: string, reason?: string): TakeoverStatus
  /** Resolve when the agent controls the tab again (or, with untilReclaimSettled, when the user declines), at waitMs at the latest. */
  waitForControl(browserId: string, runtimeTabId: string, options: { waitMs: number; signal?: AbortSignal; untilReclaimSettled?: boolean }): Promise<TakeoverStatus>
  /** The user controls this tab (or a page it opened in the takeover): agent operations on it are refused. */
  userControls(browserId: string, runtimeTabId: string): boolean
  /** Relay-wide counters for diagnostics (no content). */
  stats(): { tickets: number; viewers: number; media: number; framesRelayed: number; framesDropped: number; eventsRelayed: number; inputRelayed: number; inputDropped: number; controlDropped: number; takeovers: number }
  close(): void
}

type Ticket = { browserId: string; issuer: LiveIssuer; runtimeTabId?: string; seq: number; expiresAt: number }
type Outbound = { kind: 'frame' | 'event' | 'control'; data: string | Uint8Array; bytes: number }
type Viewer = {
  ws: LiveSocket
  browserId: string
  issuer: LiveIssuer
  runtimeTabId?: string
  queue: Outbound[]
  queuedBytes: number
  lastStatus?: string
  closing: boolean
  /** This viewer relayed takeover input: when it goes away, release what it may still hold. */
  sentInput?: boolean
  /** Start of the control-request window in which this viewer was told its requests are ignored. */
  controlNoticeAt?: number
  /** Takeover Fit: this viewer's stage size while it can act in the takeover (`seq` orders the requests: the latest wins). */
  fit?: { viewport: TakeoverViewport; seq: number }
}
/** The user controls one tab of a browser through live view, and the pages it opens meanwhile. */
type Control = {
  /** The tab the takeover started with: its identity for the agent's tools and the runtime's control frames. */
  runtimeTabId: string
  /** Every tab of the takeover (the first one, then pages it opened, as the runtime reports). */
  tabs: string[]
  /** The tab that streams and receives input. */
  current: string
  by: 'user' | 'agent'
  /** Who started it, for the audit trail. */
  startedBy: 'agent' | 'viewer-dashboard' | 'viewer-mcp'
  since: number
  reason?: string
  /** Last deliberate input (not pointer moves): presses, releases, keys, wheel, text, dialog answers. */
  lastInput: number
  reclaim?: { at: number; reason?: string }
  /** Since when no viewer can show the takeover (undefined while one can). */
  noViewerSince?: number
  /** An agent action begun before the takeover still runs; the runtime holds input until it settles. */
  busy: boolean
  dialog?: LiveDialog
  /** Fit (live-fit.v1): the size the runtime lays the takeover's tabs out at now, from a viewer's request (see updateFit). */
  viewport?: TakeoverViewport
  /** Until when `viewport` stays although no viewer asks for it any more: the viewer that asked left. */
  fitHeldUntil?: number
}
type BrowserLive = {
  id: string
  connected: boolean
  binding?: { instanceId: string; credentialEpoch: number; token: string }
  /** Runtime instance this state belongs to; kept across disconnects so a reconnect of the same Chrome keeps the takeover. */
  instanceId?: string
  capable: boolean
  controlCapable: boolean
  /** The runtime takes the user's back, forward and reload during takeover (live-navigate.v1). */
  navigateCapable: boolean
  /** The runtime lays the takeover's tabs out at a viewer's size (live-fit.v1). */
  fitCapable: boolean
  /** When a Fit size last went to the runtime, and the pending newer one (see fitIntervalMs). */
  fitAt: number
  fitTimer?: ReturnType<typeof setTimeout>
  optedIn: boolean
  state: LiveState
  stateTabId?: string
  detail?: string
  followTabId?: string
  viewers: Set<Viewer>
  media?: LiveSocket
  /** JSON of the last watch frame successfully sent, to avoid duplicates. */
  lastWatch?: string
  sessionActive: boolean
  frameWindow: { start: number; count: number }
  eventWindow: { start: number; count: number }
  inputWindow: { start: number; count: number }
  controlWindow: { start: number; count: number }
  control?: Control
  /** JSON of the last control frame sent on this control connection. */
  lastControl?: string
  lastEnd?: { reason: ControlEndReason; at: number; runtimeTabId: string; tabs: string[] }
  declined?: { at: number; runtimeTabId: string }
  /** Agent waits, re-checked on every takeover change. */
  waiters: Set<() => void>
  /**
   * Pings sent to the runtime on this control connection and its answers so far, with the waits for
   * them (!803). The runtime answers each ping in order, after the frames sent before it.
   */
  pings: Pings
}
type Pings = { sent: number; answered: number; waits: Set<{ ping: number; done: () => void }> }
const noPings = (): Pings => ({ sent: 0, answered: 0, waits: new Set() })

const TICKET = /^lvt_[A-Za-z0-9_-]{43}$/
const TOKEN = /^br_[A-Za-z0-9_-]{16,500}$/
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const issuerKey = (issuer: LiveIssuer) => issuer.kind === 'mcp' ? `mcp:${issuer.tokenId}` : `dashboard:${issuer.userId}:${issuer.sessionId}`
function toBytes(data: string | Buffer | Uint8Array | ArrayBuffer): Uint8Array | null {
  if (typeof data === 'string') return null
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return data
}
function textOf(data: string | Buffer | Uint8Array | ArrayBuffer): string | null {
  return typeof data === 'string' && data.length <= MAX_LIVE_TEXT_BYTES ? data : null
}
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

export function createLiveRelay(deps: LiveDeps): LiveRelay {
  const limits: LiveLimits = { ...DEFAULT_LIVE_LIMITS, ...deps.limits }
  limits.ticketTtlMs = Math.min(limits.ticketTtlMs, 60_000)
  const relayUrl = new URL('/ws/watch', deps.publicUrl)
  relayUrl.protocol = relayUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const tickets = new Map<string, Ticket>()
  const browsers = new Map<string, BrowserLive>()
  const pending = new Set<LiveSocket>()
  const viewers = new Set<Viewer>()
  const viewerOf = new WeakMap<LiveSocket, Viewer>()
  const media = new Set<LiveSocket>()
  /** browserId -> latest revokeBrowser (sequence and time), kept long enough to refuse tickets admitted concurrently. */
  const revocations = new Map<string, { seq: number; at: number }>()
  let sequence = 0
  /** Orders viewers' Fit requests: the latest wins. */
  let fitSequence = 0
  const counters = { framesRelayed: 0, framesDropped: 0, eventsRelayed: 0, inputRelayed: 0, inputDropped: 0, controlDropped: 0, takeovers: 0 }
  let lastRevalidation = Date.now()
  let revalidating = false
  let closed = false

  const browser = (id: string): BrowserLive => {
    let entry = browsers.get(id)
    if (!entry) {
      entry = { id, connected: false, capable: false, controlCapable: false, navigateCapable: false, fitCapable: false, fitAt: 0, optedIn: false, state: 'disabled', viewers: new Set(), sessionActive: false, frameWindow: { start: 0, count: 0 }, eventWindow: { start: 0, count: 0 }, inputWindow: { start: 0, count: 0 }, controlWindow: { start: 0, count: 0 }, waiters: new Set(), pings: noPings() }
      browsers.set(id, entry)
    }
    return entry
  }
  const forgetIfIdle = (entry: BrowserLive) => {
    if (browsers.get(entry.id) !== entry) return
    if (!entry.connected && !entry.viewers.size && !entry.media && !entry.control && !entry.waiters.size && ![...tickets.values()].some(t => t.browserId === entry.id)) browsers.delete(entry.id)
  }
  const audit = (browserId: string, status: string, tool: 'live_view' | 'live_takeover' = 'live_view') => {
    void deps.audit(browserId, tool, status).catch(() => console.error('Could not record live view audit metadata'))
  }
  const safeClose = (ws: LiveSocket, code: number, reason: string) => { try { ws.close(code, reason) } catch { /* already closed */ } }

  // ------------------------------------------------------------------ viewers

  function flush(viewer: Viewer) {
    while (viewer.queue.length && viewer.ws.getBufferedAmount() < limits.viewerHighWaterBytes) {
      const item = viewer.queue.shift()!
      viewer.queuedBytes -= item.bytes
      if (viewer.ws.send(item.data) === 0) return
    }
  }
  function deliver(viewer: Viewer, item: Outbound) {
    if (viewer.closing) return
    if (!viewer.queue.length && viewer.ws.getBufferedAmount() < limits.viewerHighWaterBytes) {
      viewer.ws.send(item.data)
      return
    }
    viewer.queue.push(item)
    viewer.queuedBytes += item.bytes
    // Bounded buffer: drop the oldest frames first (a newer frame supersedes them), then the oldest events.
    const count = (kind: Outbound['kind']) => viewer.queue.reduce((n, entry) => n + (entry.kind === kind ? 1 : 0), 0)
    const dropOldest = (kind: Outbound['kind']) => {
      const index = viewer.queue.findIndex(entry => entry.kind === kind)
      if (index < 0) return false
      const [removed] = viewer.queue.splice(index, 1)
      viewer.queuedBytes -= removed!.bytes
      if (kind === 'frame') counters.framesDropped++
      return true
    }
    while (count('frame') > limits.viewerQueueFrames) dropOldest('frame')
    while (count('event') > limits.viewerQueueEvents) dropOldest('event')
    while (count('control') > 16) dropOldest('control')
    while (viewer.queuedBytes > limits.viewerQueueBytes && (dropOldest('frame') || dropOldest('event'))) { /* trimmed */ }
  }
  const sendControl = (viewer: Viewer, value: object) => {
    const data = JSON.stringify(value)
    deliver(viewer, { kind: 'control', data, bytes: data.length })
  }

  function viewerStatus(entry: BrowserLive, viewer: Viewer): ViewerStatus {
    let state: ViewerState
    if (!entry.connected) state = 'offline'
    else if (!entry.capable) state = 'unsupported'
    else if (!entry.optedIn) state = 'waiting_opt_in'
    else if (entry.stateTabId !== undefined && !sees(viewer, entry.stateTabId) && ['starting', 'streaming', 'not_visible'].includes(entry.state)) state = 'other_tab'
    else state = entry.state
    const streaming = entry.connected && !!entry.media && (entry.state === 'streaming' || entry.state === 'not_visible')
    const control = viewerControl(entry, viewer)
    return {
      type: 'status', state, optedIn: entry.optedIn, capable: entry.capable, connected: entry.connected, streaming, viewers: entry.viewers.size,
      ...(entry.stateTabId !== undefined ? { runtimeTabId: entry.stateTabId } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(control ? { control } : {}),
    }
  }
  /**
   * The viewer is shown this tab: it is not pinned to another one. The tabs of a
   * takeover count as one, so a viewer pinned to the tab handed over follows the
   * sign-in pop-up it opened.
   */
  const sees = (viewer: Viewer, runtimeTabId: string) => {
    if (viewer.runtimeTabId === undefined || viewer.runtimeTabId === runtimeTabId) return true
    const tabs = browsers.get(viewer.browserId)?.control?.tabs
    return !!tabs && tabs.includes(viewer.runtimeTabId) && tabs.includes(runtimeTabId)
  }
  const visibleViewers = (entry: BrowserLive, runtimeTabId: string) => [...entry.viewers].filter(viewer => sees(viewer, runtimeTabId)).length
  /** The runtime streams this tab to viewers now. */
  const streams = (entry: BrowserLive, runtimeTabId: string) => entry.connected && entry.capable && entry.optedIn && entry.stateTabId === runtimeTabId && (entry.state === 'streaming' || entry.state === 'not_visible')
  function viewerControl(entry: BrowserLive, viewer: Viewer): ViewerControl | undefined {
    const control = entry.control
    if (control) {
      // Viewers of other tabs learn that the user controls a tab, not the page's dialog. No viewer gets
      // the agent's takeover note: live view does not show it (browser_takeover_status reports it).
      const visible = sees(viewer, control.current)
      return {
        available: visible && streams(entry, control.current), holder: 'user', runtimeTabId: control.current, by: control.by,
        ...(visible ? { tabs: [...control.tabs] } : {}),
        ...(control.busy && visible ? { busy: true } : {}),
        ...(control.reclaim ? { reclaim: { ...(control.reclaim.reason && visible ? { reason: control.reclaim.reason } : {}), idleMs: limits.reclaimIdleMs } } : {}),
        ...(control.dialog && visible ? { dialog: control.dialog } : {}),
        ...(entry.navigateCapable && visible ? { navigate: true } : {}),
        ...(entry.fitCapable && visible ? { fit: true } : {}),
      }
    }
    // Runtimes without live-control.v1 never get takeover UI.
    if (!entry.controlCapable) return undefined
    const tab = entry.stateTabId
    return { available: tab !== undefined && sees(viewer, tab) && streams(entry, tab), holder: 'agent', ...(entry.navigateCapable ? { navigate: true } : {}), ...(entry.lastEnd ? { ended: entry.lastEnd.reason } : {}) }
  }
  function broadcastStatus(entry: BrowserLive) {
    for (const viewer of entry.viewers) {
      const status = viewerStatus(entry, viewer)
      const json = JSON.stringify(status)
      if (json === viewer.lastStatus) continue
      viewer.lastStatus = json
      deliver(viewer, { kind: 'control', data: json, bytes: json.length })
    }
  }

  /** Tell the runtime whether anyone is watching; audit session start/stop. */
  function updateWatch(entry: BrowserLive) {
    const watching = entry.viewers.size > 0
    if (watching && !entry.sessionActive) { entry.sessionActive = true; audit(entry.id, 'start') }
    if (!watching && entry.sessionActive) { entry.sessionActive = false; audit(entry.id, 'stop') }
    // Protocol-1 or otherwise incapable runtimes never receive watch frames.
    if (!entry.connected || !entry.capable) { entry.lastWatch = undefined; return }
    const frame: WatchFrame = watching
      ? { type: 'watch', active: true, viewers: entry.viewers.size, ...(entry.followTabId !== undefined ? { followTabId: entry.followTabId } : {}) }
      : { type: 'watch', active: false }
    const json = JSON.stringify(frame)
    if (json === entry.lastWatch) return
    if (!watching && entry.lastWatch === undefined) return // never told it to start
    entry.lastWatch = deps.sendWatch(entry.id, frame) ? json : undefined
    if (!watching) entry.lastWatch = undefined
    if (!watching && entry.media) safeClose(entry.media, 1000, 'No viewers')
  }

  function removeViewer(viewer: Viewer, code?: number, reason?: string, end?: string) {
    if (!viewers.has(viewer)) return
    viewers.delete(viewer)
    const entry = browsers.get(viewer.browserId)
    entry?.viewers.delete(viewer)
    if (code !== undefined) {
      if (end) { try { viewer.ws.send(JSON.stringify({ type: 'end', reason: end })) } catch { /* closed */ } }
      viewer.closing = true
      viewer.queue = []
      viewer.queuedBytes = 0
      safeClose(viewer.ws, code, reason ?? 'Closed')
    }
    if (entry) {
      const control = entry.control
      // A key or button this viewer held would stay down in Chrome after its connection dropped.
      if (control && viewer.sentInput && entry.connected && deps.sendRuntime(entry.id, { type: 'input', runtimeTabId: control.current, event: { kind: 'release' } })) counters.inputRelayed++
      // Its Fit size stays a moment (another viewer's latest request takes over at once), see updateFit.
      if (control && viewer.fit) {
        viewer.fit = undefined
        control.fitHeldUntil = Date.now() + limits.fitGraceMs
        updateFit(entry)
      }
      // Control stays with the user; a request for it is granted after a short grace without viewers (see sweep).
      trackViewers(entry)
      updateWatch(entry)
      broadcastStatus(entry)
      forgetIfIdle(entry)
    }
  }
  /** End the whole watch session for a browser (Stop in a viewer or in the runtime, revocation). */
  function endSession(entry: BrowserLive, end: string, code: number = LIVE_CLOSE.ended) {
    // Without a stream there is no takeover: control returns to the agent first.
    endControl(entry, end === 'revoked' ? 'revoked' : 'live_view_stopped')
    for (const viewer of [...entry.viewers]) removeViewer(viewer, code, end === 'revoked' ? 'Revoked' : 'Live view ended', end)
  }

  // ----------------------------------------------------------------- takeover

  /** Tell the runtime which tab the user controls (or that none is), and the Fit size in effect, once per change and connection. */
  function syncControl(entry: BrowserLive) {
    if (!entry.connected || !entry.controlCapable) { entry.lastControl = undefined; return }
    const control = entry.control
    const frame: ControlFrame = control
      ? { type: 'control', active: true, runtimeTabId: control.runtimeTabId, ...(entry.fitCapable && control.viewport ? { viewport: { ...control.viewport } } : {}) }
      : { type: 'control', active: false }
    const json = JSON.stringify(frame)
    if (json === entry.lastControl) return
    if (!entry.control && entry.lastControl === undefined) return // never activated on this connection
    entry.lastControl = deps.sendRuntime(entry.id, frame) && entry.control ? json : undefined
  }
  const notifyControl = (entry: BrowserLive) => { for (const waiter of [...entry.waiters]) waiter() }
  /**
   * Resolves once the runtime has handled the frames sent to it before now (!803): it answers a ping
   * only after them, and reports what they changed first, such as a takeover's control state and a
   * dialog already open in the tab. At `ms` at the latest: a runtime that does not answer, a
   * connection that ends. Pings are counted, so a late answer never ends a later ping's wait.
   */
  function runtimeCaughtUp(entry: BrowserLive, ms: number): Promise<void> {
    if (!entry.connected || !deps.sendRuntime(entry.id, { type: 'ping' })) return Promise.resolve()
    const pings = entry.pings
    const wait = { ping: ++pings.sent, done: () => {} }
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => wait.done(), ms)
      wait.done = () => { clearTimeout(timer); pings.waits.delete(wait); resolve() }
      pings.waits.add(wait)
    })
  }
  /** A new control connection, or none: nothing will answer the pings sent before. */
  function forgetPings(entry: BrowserLive) {
    const pings = entry.pings
    entry.pings = noPings()
    for (const wait of [...pings.waits]) wait.done()
  }
  /** Note when the takeover lost its last viewer: an unanswered request for control is granted after a grace (see sweep). */
  function trackViewers(entry: BrowserLive) {
    const control = entry.control
    if (!control) return
    if (visibleViewers(entry, control.current)) control.noViewerSince = undefined
    else control.noViewerSince ??= Date.now()
  }
  function startControl(entry: BrowserLive, runtimeTabId: string, by: Control['by'], startedBy: Control['startedBy'], reason?: string) {
    const now = Date.now()
    entry.control = { runtimeTabId, tabs: [runtimeTabId], current: runtimeTabId, by, startedBy, since: now, lastInput: now, busy: false, ...(reason ? { reason } : {}) }
    entry.declined = undefined
    counters.takeovers++
    audit(entry.id, `start:${startedBy}`, 'live_takeover')
    trackViewers(entry)
    // The control frame precedes any input on the same ordered control socket.
    syncControl(entry)
    // Keep the stream on the controlled tab, whatever the agent does elsewhere.
    if (entry.followTabId !== runtimeTabId) {
      entry.followTabId = runtimeTabId
      if (entry.viewers.size) updateWatch(entry)
    }
    broadcastStatus(entry)
    notifyControl(entry)
  }
  function endControl(entry: BrowserLive, reason: ControlEndReason) {
    const control = entry.control
    if (!control) return
    entry.control = undefined
    // Fit ends with the takeover (the runtime gives the tabs their own size back); each takeover asks anew.
    for (const viewer of entry.viewers) viewer.fit = undefined
    clearTimeout(entry.fitTimer)
    entry.fitTimer = undefined
    entry.lastEnd = { reason, at: Date.now(), runtimeTabId: control.runtimeTabId, tabs: [...control.tabs] }
    audit(entry.id, `stop:${reason}`, 'live_takeover')
    syncControl(entry)
    broadcastStatus(entry)
    notifyControl(entry)
    forgetIfIdle(entry)
  }
  const notice = (viewer: Viewer, code: string) => sendControl(viewer, { type: 'control_refused', code })

  // --------------------------------------------------------------------- fit

  const sameViewport = (a: TakeoverViewport | undefined, b: TakeoverViewport | undefined) => a?.width === b?.width && a?.height === b?.height
  /**
   * A viewer's Fit (live-fit.v1): its stage size, or null when it stops asking. Taken only while
   * the runtime can honour it and the viewer can act in the takeover (it shows the tab the user
   * controls); otherwise dropped. Malformed sizes close the socket, as other malformed messages do.
   */
  function fitRequest(viewer: Viewer, message: Record<string, unknown>) {
    const viewport = sanitizeTakeoverViewport(message.viewport)
    if (viewport === undefined) { removeViewer(viewer, LIVE_CLOSE.invalid, 'Invalid fit request'); return }
    const entry = browsers.get(viewer.browserId)
    const control = entry?.control
    if (!entry || !control) { viewer.fit = undefined; return }
    viewer.fit = viewport && entry.fitCapable && sees(viewer, control.current) ? { viewport, seq: ++fitSequence } : undefined
    updateFit(entry)
  }
  /**
   * The takeover's Fit size: the latest request of a viewer that can act in it, so with two phones the
   * one that asked last wins, and a viewer that does not ask (a desktop) sees the tab at that size.
   * When the viewer whose size is used leaves and no other asks, the size stays for fitGraceMs; a viewer
   * turning Fit off gives the tab its own size back at once, as does the end of the takeover. At most one
   * change per fitIntervalMs goes to the runtime; a newer size waits for the rest of the interval.
   */
  function updateFit(entry: BrowserLive) {
    const control = entry.control
    if (!control || closed) return
    const now = Date.now()
    let latest: Viewer['fit']
    for (const viewer of entry.viewers) if (viewer.fit && sees(viewer, control.current) && (!latest || viewer.fit.seq > latest.seq)) latest = viewer.fit
    let target: TakeoverViewport | undefined
    if (!entry.fitCapable) control.fitHeldUntil = undefined
    else if (latest) { target = latest.viewport; control.fitHeldUntil = undefined }
    else if (control.fitHeldUntil !== undefined && now < control.fitHeldUntil) target = control.viewport
    else control.fitHeldUntil = undefined
    if (sameViewport(control.viewport, target)) return
    const wait = entry.fitAt + limits.fitIntervalMs - now
    if (wait > 0) {
      entry.fitTimer ??= setTimeout(() => { entry.fitTimer = undefined; updateFit(entry) }, wait)
      entry.fitTimer.unref?.()
      return
    }
    entry.fitAt = now
    control.viewport = target && { ...target }
    syncControl(entry)
  }

  /** Takeover requests from a viewer: take, release (give back) or keep (decline the agent's request). */
  function controlRequest(viewer: Viewer, message: Record<string, unknown>) {
    const entry = browsers.get(viewer.browserId)
    if (!entry) return
    const control = entry.control
    const tab = message.runtimeTabId
    if (tab !== undefined && !isRuntimeTabId(tab)) { removeViewer(viewer, LIVE_CLOSE.invalid, 'Invalid control request'); return }
    switch (message.action) {
      case 'take': {
        if (typeof tab !== 'string') { removeViewer(viewer, LIVE_CLOSE.invalid, 'Invalid control request'); return }
        if (control) {
          if (control.tabs.includes(tab) && sees(viewer, tab)) { viewer.lastStatus = undefined; broadcastStatus(entry) }
          else notice(viewer, 'other_tab')
          return
        }
        // Only the tab this viewer is shown right now, so the user controls what they see.
        if (!entry.controlCapable || !sees(viewer, tab) || !streams(entry, tab)) { notice(viewer, entry.controlCapable ? 'unavailable' : 'unsupported'); return }
        startControl(entry, tab, 'user', viewer.issuer.kind === 'mcp' ? 'viewer-mcp' : 'viewer-dashboard')
        return
      }
      case 'release':
        if (control && sees(viewer, control.current) && (tab === undefined || control.tabs.includes(tab))) endControl(entry, control.reclaim ? 'reclaim_accepted' : 'user_released')
        return
      case 'keep':
        if (!control?.reclaim || !sees(viewer, control.current) || (tab !== undefined && !control.tabs.includes(tab))) return
        control.reclaim = undefined
        control.lastInput = Date.now()
        entry.declined = { at: Date.now(), runtimeTabId: control.runtimeTabId }
        broadcastStatus(entry)
        notifyControl(entry)
        return
      default:
        removeViewer(viewer, LIVE_CLOSE.invalid, 'Invalid control request')
    }
  }

  /**
   * One user input event for the tab of the takeover that streams now. Late input
   * (after control ended or moved to another tab) is dropped, not refused. Input
   * needs the stream, so the user acts on what they see; releases (of a key, a
   * button, everything) always pass, so nothing stays held.
   */
  function userInput(viewer: Viewer, message: Record<string, unknown>) {
    const entry = browsers.get(viewer.browserId)
    const control = entry?.control
    if (!entry || !control || !entry.connected || message.runtimeTabId !== control.current || !sees(viewer, control.current)) { counters.inputDropped++; return }
    const event = sanitizeLiveInput(message.event)
    if (!event) { counters.inputDropped++; return }
    // Back, forward, reload and show need a runtime that takes them (live-navigate.v1).
    if ((event.kind === 'navigate' || event.kind === 'show') && !entry.navigateCapable) { counters.inputDropped++; return }
    const releasing = isLiveRelease(event)
    // An HTTP sign-in is answered from the viewer's card, not on the picture: while a navigation waits
    // for it, Chrome may send no picture of a tab it does not show (!799).
    const signIn = event.kind === 'dialog' && control.dialog?.type === 'http_auth'
    if (!releasing && !signIn && !streams(entry, control.current)) { counters.inputDropped++; return }
    // Rate limit: only relayed events count; releases and dialog answers get twice the room.
    const window = entry.inputWindow, now = Date.now()
    if (now - window.start >= 1000) { window.start = now; window.count = 0 }
    if (window.count >= limits.maxInputPerSecond * (releasing || event.kind === 'dialog' ? 2 : 1)) { counters.inputDropped++; return }
    window.count++
    // Pointer moves alone (a resting hand, a scrolled chat) do not keep control from returning to the agent.
    if (event.kind !== 'release' && !(event.kind === 'mouse' && event.type === 'move')) control.lastInput = now
    const frame: InputFrame = { type: 'input', runtimeTabId: control.current, event }
    if (!deps.sendRuntime(entry.id, frame)) { counters.inputDropped++; return }
    counters.inputRelayed++
    if (event.kind !== 'release') viewer.sentInput = true
  }

  function takeoverStatusOf(browserId: string, runtimeTabId: string): TakeoverStatus {
    const entry = browsers.get(browserId)
    const control = entry?.control
    const mine = !!control && control.tabs.includes(runtimeTabId)
    const iso = (ms: number) => new Date(ms).toISOString()
    return {
      controller: mine ? 'user' : 'agent',
      ...(mine ? {
        takeover: {
          by: control.by, since: iso(control.since), ...(control.reason ? { reason: control.reason } : {}), lastInputAt: iso(control.lastInput),
          openedTabs: control.tabs.length - 1, dialogOpen: !!control.dialog, passkeyPromptOpen: control.dialog?.type === 'passkey', httpAuthOpen: control.dialog?.type === 'http_auth', agentActionRunning: control.busy,
          ...(control.reclaim ? { reclaim: { requestedAt: iso(control.reclaim.at), ...(control.reclaim.reason ? { reason: control.reclaim.reason } : {}), returnsAfterIdleMs: limits.reclaimIdleMs } } : {}),
        },
      } : {}),
      ...(mine && entry.declined && control.tabs.includes(entry.declined.runtimeTabId) ? { reclaimDeclinedAt: iso(entry.declined.at) } : {}),
      ...(control && !mine ? { userControlsOtherTab: true as const } : {}),
      ...(!mine && entry?.lastEnd?.tabs.includes(runtimeTabId) ? { lastEnded: { reason: entry.lastEnd.reason, at: iso(entry.lastEnd.at) } } : {}),
      viewers: entry ? visibleViewers(entry, runtimeTabId) : 0,
      liveView: statusOf(browserId),
    }
  }
  function statusOf(browserId: string): LiveStatus {
    const entry = browsers.get(browserId)
    if (!entry) return { optedIn: false, capable: false, viewers: 0, streaming: false, state: 'disabled', controlCapable: false, takeover: false }
    return {
      optedIn: entry.optedIn, capable: entry.capable, viewers: entry.viewers.size, streaming: entry.connected && !!entry.media && (entry.state === 'streaming' || entry.state === 'not_visible'),
      state: entry.state, controlCapable: entry.controlCapable, takeover: !!entry.control,
    }
  }

  async function authenticateViewer(ws: LiveSocket, message: Record<string, unknown>) {
    if (message.type !== 'auth' || typeof message.ticket !== 'string' || !TICKET.test(message.ticket)) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Ticket required'); return }
    const key = hash(message.ticket)
    const ticket = tickets.get(key)
    tickets.delete(key) // single use, whatever happens next
    if (!ticket || ticket.expiresAt <= Date.now()) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Invalid or expired ticket'); return }
    let valid = false
    try { valid = await deps.issuerValid(ticket.issuer) } catch { valid = false }
    if (!pending.has(ws) || closed) return
    if (!valid || (revocations.get(ticket.browserId)?.seq ?? -1) > ticket.seq) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Access revoked'); return }
    const entry = browser(ticket.browserId)
    if (entry.viewers.size >= limits.maxViewersPerBrowser) { safeClose(ws, LIVE_CLOSE.tooMany, 'Too many viewers for this browser'); return }
    if (viewers.size >= limits.maxViewers) { safeClose(ws, LIVE_CLOSE.tooMany, 'Too many viewers'); return }
    pending.delete(ws)
    clearTimeout(ws.data.deadline)
    ws.data.authenticated = true
    ws.data.browserId = ticket.browserId
    ws.data.lastSeen = Date.now()
    const viewer: Viewer = { ws, browserId: ticket.browserId, issuer: ticket.issuer, runtimeTabId: ticket.runtimeTabId, queue: [], queuedBytes: 0, closing: false }
    viewers.add(viewer)
    viewerOf.set(ws, viewer)
    entry.viewers.add(viewer)
    sendControl(viewer, { type: 'ready', browserId: ticket.browserId, ...(ticket.runtimeTabId !== undefined ? { runtimeTabId: ticket.runtimeTabId } : {}) })
    trackViewers(entry)
    updateWatch(entry)
    broadcastStatus(entry)
  }

  function viewerMessage(ws: LiveSocket, data: string | Buffer | Uint8Array | ArrayBuffer) {
    const text = textOf(data)
    const message = text === null ? null : parseObject(text)
    if (!ws.data.authenticated) {
      if (ws.data.authenticating || !message) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Ticket required'); return }
      ws.data.authenticating = true
      void authenticateViewer(ws, message).catch(() => safeClose(ws, LIVE_CLOSE.unauthorized, 'Authentication failed'))
      return
    }
    const viewer = viewerOf.get(ws)
    if (!viewer) return
    // Pings, Stop and takeover (control requests; input while the user controls the tab) are the only messages a viewer may send.
    if (message?.type === 'ping') { ws.data.lastSeen = Date.now(); sendControl(viewer, { type: 'pong' }); return }
    if (message?.type === 'stop') {
      ws.data.lastSeen = Date.now()
      const entry = browsers.get(viewer.browserId)
      if (entry) endSession(entry, 'stopped_by_viewer')
      return
    }
    if (message?.type === 'control') {
      ws.data.lastSeen = Date.now()
      // Takes and releases are audited in the shared database: bound well-formed requests per browser,
      // whatever its viewers send (malformed ones still close the socket in controlRequest).
      const entry = browsers.get(viewer.browserId)
      const action = message.action
      if (entry && (action === 'take' || action === 'release' || action === 'keep') && rateLimited(entry.controlWindow, limits.maxControlRequests, limits.controlWindowMs)) {
        counters.controlDropped++
        // Every viewer whose request is ignored hears it once per window (at most maxViewersPerBrowser notices).
        if (viewer.controlNoticeAt !== entry.controlWindow.start) { viewer.controlNoticeAt = entry.controlWindow.start; notice(viewer, 'rate_limited') }
        return
      }
      controlRequest(viewer, message)
      return
    }
    if (message?.type === 'input') { ws.data.lastSeen = Date.now(); userInput(viewer, message); return }
    if (message?.type === 'fit') { ws.data.lastSeen = Date.now(); fitRequest(viewer, message); return }
    removeViewer(viewer, LIVE_CLOSE.invalid, 'Unsupported viewer message')
  }

  // -------------------------------------------------------------------- media

  async function authenticateMedia(ws: LiveSocket, message: Record<string, unknown>) {
    if (message.type !== 'auth' || typeof message.token !== 'string' || !TOKEN.test(message.token)) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Authentication required'); return }
    let auth: { browserId: string } | null = null
    try { auth = await deps.authenticateConnectionToken(message.token) } catch { auth = null }
    if (!pending.has(ws) || closed) return
    if (!auth) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Invalid connection token'); return }
    const entry = browser(auth.browserId)
    // Media is only accepted alongside a live, authenticated control connection.
    if (!entry.connected || !entry.binding || entry.binding.token !== message.token || entry.binding.instanceId !== message.instanceId || entry.binding.credentialEpoch !== message.credentialEpoch) { safeClose(ws, LIVE_CLOSE.controlRequired, 'Matching control connection required'); return }
    if (media.size >= limits.maxMediaSockets && entry.media === undefined) { safeClose(ws, LIVE_CLOSE.tooMany, 'Too many media connections'); return }
    pending.delete(ws)
    clearTimeout(ws.data.deadline)
    ws.data.authenticated = true
    ws.data.browserId = auth.browserId
    ws.data.token = message.token
    ws.data.lastSeen = Date.now()
    if (entry.media && entry.media !== ws) safeClose(entry.media, LIVE_CLOSE.replaced, 'Media connection replaced')
    entry.media = ws
    media.add(ws)
    ws.send(JSON.stringify({ type: 'ready' }))
    broadcastStatus(entry)
  }

  function rateLimited(window: { start: number; count: number }, max: number, windowMs = 1000) {
    const now = Date.now()
    if (now - window.start >= windowMs) { window.start = now; window.count = 0 }
    return ++window.count > max
  }

  function mediaMessage(ws: LiveSocket, data: string | Buffer | Uint8Array | ArrayBuffer) {
    if (!ws.data.authenticated) {
      const text = textOf(data)
      const message = text === null ? null : parseObject(text)
      if (ws.data.authenticating || !message) { safeClose(ws, LIVE_CLOSE.unauthorized, 'Authentication required'); return }
      ws.data.authenticating = true
      void authenticateMedia(ws, message).catch(() => safeClose(ws, LIVE_CLOSE.unauthorized, 'Authentication failed'))
      return
    }
    const entry = ws.data.browserId ? browsers.get(ws.data.browserId) : undefined
    if (!entry || entry.media !== ws || !entry.connected || !entry.optedIn || !entry.capable) return
    ws.data.lastSeen = Date.now()
    const bytes = toBytes(data)
    if (bytes) {
      // Frames: validate the fixed header, never look inside the image.
      if (bytes.byteLength > limits.maxFrameBytes) { counters.framesDropped++; return }
      const header = parseLiveFrameHeader(bytes)
      if (!header || !entry.viewers.size || rateLimited(entry.frameWindow, limits.maxFramesPerSecond)) { counters.framesDropped++; return }
      for (const viewer of entry.viewers) {
        if (!sees(viewer, header.runtimeTabId)) continue
        deliver(viewer, { kind: 'frame', data: bytes, bytes: bytes.byteLength })
      }
      counters.framesRelayed++
      return
    }
    const text = textOf(data)
    const message = text === null ? null : parseObject(text)
    if (!message || message.type === 'ping') return
    if (message.type !== 'event' || !entry.viewers.size || rateLimited(entry.eventWindow, limits.maxEventsPerSecond)) return
    const event = sanitizeLiveEvent(message.event)
    if (!event) return
    const json = JSON.stringify({ type: 'event', event })
    for (const viewer of entry.viewers) {
      if (!sees(viewer, event.runtimeTabId)) continue
      deliver(viewer, { kind: 'event', data: json, bytes: json.length })
    }
    counters.eventsRelayed++
  }

  // -------------------------------------------------------------- maintenance

  async function revalidate() {
    if (revalidating) return
    revalidating = true
    try {
      const groups = new Map<string, Viewer[]>()
      for (const viewer of viewers) {
        const key = issuerKey(viewer.issuer)
        groups.set(key, [...(groups.get(key) ?? []), viewer])
      }
      await Promise.all([...groups.values()].map(async group => {
        let valid = false
        try { valid = await deps.issuerValid(group[0]!.issuer) } catch { valid = false }
        if (!valid) for (const viewer of group) removeViewer(viewer, LIVE_CLOSE.unauthorized, 'Access revoked', 'revoked')
      }))
      await Promise.all([...media].map(async ws => {
        let auth: { browserId: string } | null = null
        try { auth = ws.data.token ? await deps.authenticateConnectionToken(ws.data.token) : null } catch { auth = null }
        if (!auth || auth.browserId !== ws.data.browserId) safeClose(ws, LIVE_CLOSE.unauthorized, 'Connection token revoked')
      }))
    } finally { revalidating = false }
  }

  function sweep() {
    const now = Date.now()
    for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key)
    for (const [id, revoked] of revocations) if (now - revoked.at > limits.ticketTtlMs + limits.authTimeoutMs + 60_000) revocations.delete(id)
    for (const viewer of viewers) if (now - viewer.ws.data.lastSeen > limits.viewerIdleMs) removeViewer(viewer, LIVE_CLOSE.idle, 'Idle viewer', 'idle')
    for (const ws of media) if (now - ws.data.lastSeen > limits.mediaIdleMs) safeClose(ws, LIVE_CLOSE.idle, 'Idle media connection')
    // The agent asked for control back: it returns once the user stays idle, or once no viewer has
    // been there for a short grace (a reload or a reconnect of the viewer does not grant it).
    for (const entry of [...browsers.values()]) {
      const control = entry.control
      // A Fit size whose viewer left without another asking: the tab gets its own size back after the grace.
      if (control?.fitHeldUntil !== undefined && now >= control.fitHeldUntil) updateFit(entry)
      if (!control?.reclaim) continue
      if (control.noViewerSince !== undefined && now - control.noViewerSince >= limits.reclaimNoViewerMs) endControl(entry, 'agent_reclaimed')
      else if (now - Math.max(control.reclaim.at, control.lastInput) >= limits.reclaimIdleMs) endControl(entry, 'reclaim_timeout')
    }
    if (now - lastRevalidation >= limits.revalidateMs) {
      lastRevalidation = now
      void revalidate()
    }
  }
  const tickMs = Math.max(20, Math.min(1000, limits.viewerIdleMs / 4, limits.mediaIdleMs / 4, limits.revalidateMs / 2, limits.reclaimIdleMs / 4, limits.reclaimNoViewerMs / 4, limits.fitGraceMs / 4))
  const timer = setInterval(sweep, tickMs)
  timer.unref?.()

  function upgrade(kind: LiveSocketData['kind'], request: Request, server: Upgrader): Response | undefined {
    const url = new URL(request.url)
    // Credentials never travel in URLs: any query string is refused outright.
    if (request.method !== 'GET' || url.search || url.hash) return Response.json({ error: 'Invalid WebSocket request' }, { status: 400 })
    if (kind === 'media') {
      const origin = request.headers.get('origin')
      if (origin) return Response.json({ error: 'Origin not allowed' }, { status: 403 })
    }
    if (closed || pending.size >= limits.maxPendingSockets) return Response.json({ error: 'Connection limit reached' }, { status: 503 })
    const now = Date.now()
    if (server.upgrade(request, { data: { kind, id: crypto.randomUUID(), openedAt: now, lastSeen: now } })) return undefined
    return Response.json({ error: 'WebSocket upgrade required' }, { status: 426 })
  }

  return {
    limits,
    issueTicket({ browserId, issuer, runtimeTabId }) {
      if (closed) throw new Error('Live view relay is closed')
      if (typeof browserId !== 'string' || !browserId || browserId.length > 200) throw new Error('Invalid browser')
      if (runtimeTabId !== undefined && !isRuntimeTabId(runtimeTabId)) throw new Error('Invalid tab')
      const now = Date.now()
      for (const [key, existing] of tickets) if (existing.expiresAt <= now) tickets.delete(key)
      // Bounded memory: evict the oldest outstanding tickets of this browser, then globally.
      const mine = [...tickets].filter(([, t]) => t.browserId === browserId).sort((a, b) => a[1].expiresAt - b[1].expiresAt)
      while (mine.length >= limits.maxTicketsPerBrowser) tickets.delete(mine.shift()![0])
      if (tickets.size >= limits.maxTickets) {
        const oldest = [...tickets].sort((a, b) => a[1].expiresAt - b[1].expiresAt)
        while (tickets.size >= limits.maxTickets) tickets.delete(oldest.shift()![0])
      }
      const ticket = `lvt_${randomBytes(32).toString('base64url')}`
      const expiresAt = now + limits.ticketTtlMs
      tickets.set(hash(ticket), { browserId, issuer: { ...issuer }, ...(runtimeTabId !== undefined ? { runtimeTabId } : {}), seq: ++sequence, expiresAt })
      browser(browserId)
      return { ticket, expiresAt: new Date(expiresAt).toISOString(), relayUrl: relayUrl.href }
    },
    upgradeMedia: (request, server) => upgrade('media', request, server),
    upgradeViewer: (request, server) => upgrade('viewer', request, server),
    websocket: {
      open(ws) {
        if (closed) { safeClose(ws, 1001, 'Server shutting down'); return }
        pending.add(ws)
        ws.data.deadline = setTimeout(() => { if (!ws.data.authenticated) safeClose(ws, LIVE_CLOSE.unauthorized, 'Authentication timeout') }, limits.authTimeoutMs)
      },
      message(ws, data) {
        try {
          if (ws.data.kind === 'viewer') viewerMessage(ws, data)
          else mediaMessage(ws, data)
        } catch { safeClose(ws, LIVE_CLOSE.invalid, 'Invalid message') }
      },
      close(ws) {
        clearTimeout(ws.data.deadline)
        pending.delete(ws)
        if (ws.data.kind === 'viewer') {
          const viewer = viewerOf.get(ws)
          if (viewer) removeViewer(viewer)
          return
        }
        media.delete(ws)
        ws.data.token = undefined
        const entry = ws.data.browserId ? browsers.get(ws.data.browserId) : undefined
        if (entry?.media === ws) {
          entry.media = undefined
          broadcastStatus(entry)
          forgetIfIdle(entry)
        }
      },
      drain(ws) {
        const viewer = viewerOf.get(ws)
        if (viewer) flush(viewer)
      },
    },
    onRuntimeHello(browserId, hello, binding) {
      const entry = browser(browserId)
      if (entry.media) { safeClose(entry.media, LIVE_CLOSE.replaced, 'Control connection replaced'); entry.media = undefined }
      forgetPings(entry)
      const sameInstance = entry.instanceId === binding.instanceId
      entry.binding = { ...binding }
      entry.instanceId = binding.instanceId
      entry.connected = true
      entry.capable = Array.isArray(hello?.capabilities) && hello.capabilities.includes(CAPABILITIES.liveView)
      entry.controlCapable = entry.capable && !!hello?.capabilities.includes(CAPABILITIES.liveControl)
      entry.navigateCapable = entry.controlCapable && !!hello?.capabilities.includes(CAPABILITIES.liveNavigate)
      entry.fitCapable = entry.controlCapable && !!hello?.capabilities.includes(CAPABILITIES.liveFit)
      entry.optedIn = hello?.liveView?.enabled === true
      entry.state = entry.optedIn ? 'idle' : 'disabled'
      entry.stateTabId = undefined
      entry.detail = undefined
      entry.lastWatch = undefined // a new control connection: resend the watch state
      entry.lastControl = undefined // …and the takeover state
      // Runtime tab ids belong to one Chrome instance: a new instance follows nothing until the agent acts.
      if (!sameInstance) entry.followTabId = undefined
      // A takeover survives a reconnect of the same Chrome instance, not a new one (its tabs are gone).
      if (entry.control) {
        const control = entry.control
        if (!sameInstance) endControl(entry, 'runtime_changed')
        else if (!entry.optedIn) endControl(entry, 'live_view_stopped')
        else if (!entry.controlCapable) endControl(entry, 'unavailable')
        else {
          // The runtime starts over with the tab handed over (the control frame below); pages it opened return to the agent.
          control.tabs = [control.runtimeTabId]
          control.current = control.runtimeTabId
          control.busy = false
          delete control.dialog
          entry.followTabId = control.runtimeTabId
          trackViewers(entry)
          // The control frame below carries the Fit size again, if this runtime still takes it.
          updateFit(entry)
        }
      }
      syncControl(entry)
      updateWatch(entry)
      broadcastStatus(entry)
    },
    onRuntimeEvent(browserId, event) {
      const entry = browsers.get(browserId)
      if (!entry || !entry.connected || !event || typeof event !== 'object') return
      if (event.event === 'live_settings') {
        if (typeof event.enabled !== 'boolean') return
        entry.optedIn = event.enabled
        if (!event.enabled) { entry.state = 'disabled'; entry.stateTabId = undefined; entry.detail = undefined; endControl(entry, 'live_view_stopped') }
        else if (entry.state === 'disabled') entry.state = 'idle'
        broadcastStatus(entry)
        return
      }
      if (event.event === 'live_dialog') {
        const control = entry.control
        if (!control || event.runtimeTabId !== control.current) return
        const dialog = event.dialog === null ? undefined : sanitizeLiveDialog(event.dialog) ?? undefined
        if (dialog) control.dialog = dialog
        else delete control.dialog
        broadcastStatus(entry)
        notifyControl(entry)
        return
      }
      if (event.event === 'live_control_state') {
        const control = entry.control
        if (!control || event.runtimeTabId !== control.runtimeTabId) return
        // The runtime's full takeover state: the tab handed over first, then the pages it opened.
        const tabs: unknown = event.tabs
        if (!Array.isArray(tabs) || !tabs.length || tabs.length > MAX_CONTROL_TABS || tabs[0] !== control.runtimeTabId || !tabs.every(isRuntimeTabId)
          || new Set(tabs).size !== tabs.length || !tabs.includes(event.current) || typeof event.busy !== 'boolean') return
        const moved = event.current !== control.current
        control.tabs = [...tabs]
        control.current = event.current
        control.busy = event.busy
        if (moved) {
          // A dialog belongs to its tab: the runtime reports the new tab's own.
          delete control.dialog
          entry.followTabId = control.current
          if (entry.viewers.size) updateWatch(entry)
        }
        trackViewers(entry)
        updateFit(entry)
        broadcastStatus(entry)
        notifyControl(entry)
        return
      }
      if (event.event === 'live_control_lost') {
        const control = entry.control
        if (control && event.runtimeTabId === control.runtimeTabId) endControl(entry, event.reason === 'tab_closed' ? 'tab_closed' : 'unavailable')
        return
      }
      if (event.event !== 'live_state' || !isLiveState(event.state)) return
      // Only explicit local settings/hello can opt in; status cannot grant consent.
      if (!entry.optedIn && event.state !== 'disabled') return
      entry.state = event.state
      entry.stateTabId = isRuntimeTabId(event.runtimeTabId) ? event.runtimeTabId : undefined
      entry.detail = isDetailCode(event.detail) ? event.detail : undefined
      // Stop in the runtime ends the current watch session (and any takeover) for every viewer.
      if (event.state === 'stopped' && event.detail === 'user_stopped') endSession(entry, 'stopped_by_user')
      broadcastStatus(entry)
    },
    onRuntimeDisconnected(browserId) {
      const entry = browsers.get(browserId)
      if (!entry) return
      entry.binding = undefined
      entry.connected = false
      entry.lastWatch = undefined
      forgetPings(entry)
      // The takeover stays with the user: a reconnect of the same Chrome instance restores it.
      entry.lastControl = undefined
      entry.state = entry.optedIn ? 'stopped' : 'disabled'
      entry.stateTabId = undefined
      entry.detail = undefined
      if (entry.media) { safeClose(entry.media, 1000, 'Control connection closed'); entry.media = undefined }
      broadcastStatus(entry)
      notifyControl(entry)
      forgetIfIdle(entry)
    },
    onRuntimePong(browserId) {
      const entry = browsers.get(browserId)
      const pings = entry?.pings
      // Answers this relay's pings only, in order; anything beyond them is no answer of ours.
      if (!entry?.connected || !pings || pings.answered >= pings.sent) return
      pings.answered++
      for (const wait of [...pings.waits]) if (wait.ping <= pings.answered) wait.done()
    },
    followTab(browserId, runtimeTabId) {
      if (!isRuntimeTabId(runtimeTabId)) return
      const entry = browser(browserId)
      // While the user controls a tab the stream stays on it (on the takeover's current tab).
      if (entry.followTabId === runtimeTabId || (entry.control && entry.control.current !== runtimeTabId)) return
      entry.followTabId = runtimeTabId
      if (entry.viewers.size) updateWatch(entry)
      else forgetIfIdle(entry)
    },
    status: statusOf,
    revokeBrowser(browserId) {
      revocations.set(browserId, { seq: ++sequence, at: Date.now() })
      for (const [key, ticket] of tickets) if (ticket.browserId === browserId) tickets.delete(key)
      const entry = browsers.get(browserId)
      if (!entry) return
      entry.connected = false
      entry.binding = undefined
      entry.instanceId = undefined
      forgetPings(entry)
      if (entry.media) { safeClose(entry.media, LIVE_CLOSE.unauthorized, 'Revoked'); entry.media = undefined }
      endSession(entry, 'revoked', LIVE_CLOSE.unauthorized)
      forgetIfIdle(entry)
    },
    revokeIssuer(issuer) {
      const key = issuerKey(issuer)
      for (const [hashKey, ticket] of tickets) if (issuerKey(ticket.issuer) === key) tickets.delete(hashKey)
      for (const viewer of [...viewers]) if (issuerKey(viewer.issuer) === key) removeViewer(viewer, LIVE_CLOSE.unauthorized, 'Access revoked', 'revoked')
    },
    takeoverStatus: takeoverStatusOf,
    async giveControl(browserId, runtimeTabId, reason) {
      if (closed) throw new TakeoverError('live_view_unavailable', 'Live view is not available on this server.')
      if (!isRuntimeTabId(runtimeTabId)) throw new TakeoverError('tab_not_found', 'Invalid tab.')
      const entry = browsers.get(browserId)
      if (!entry?.connected) throw new TakeoverError('browser_offline', 'The browser is offline. The user can take control once the Browser MCP runtime is connected.')
      if (!entry.capable || !entry.controlCapable) throw new TakeoverError('runtime_update_required', 'The connected Browser MCP runtime cannot hand control to the user. Update the CLI to a version with takeover support; nothing was changed.')
      if (!entry.optedIn) throw new TakeoverError('live_view_disabled', 'Live view is off in the Browser MCP runtime, so the user cannot see or control the tab. Only the user can turn it on locally (browser start --live-view); nothing was changed.')
      const note = takeoverReason(reason)
      const control = entry.control
      if (!control) startControl(entry, runtimeTabId, 'agent', 'agent', note)
      else if (!control.tabs.includes(runtimeTabId)) throw new TakeoverError('user_controls_another_tab', 'The user already controls another tab of this browser in live view. Wait until they give it back, or ask for it back first; nothing was changed.')
      else {
        // Already the user's: update the note and withdraw a pending request for control.
        if (note) control.reason = note
        control.reclaim = undefined
        broadcastStatus(entry)
        notifyControl(entry)
      }
      // The runtime reports the tab it takes over from the agent (the pages it has opened, a running agent
      // action) and then a dialog already open there, a JavaScript dialog, a passkey prompt or an HTTP
      // sign-in, as the control frame arrives: often the reason to hand the tab over. The answer says
      // what it reported, instead of what the relay knew before (!803).
      await runtimeCaughtUp(entry, limits.takeoverReportMs)
      return takeoverStatusOf(browserId, runtimeTabId)
    },
    reclaimControl(browserId, runtimeTabId, reason) {
      const entry = browsers.get(browserId)
      const control = entry?.control
      if (!entry || !control || !control.tabs.includes(runtimeTabId)) return takeoverStatusOf(browserId, runtimeTabId)
      // Nobody has watched for a while, so nobody can answer: take it back now.
      // A viewer that just left (a reload, a reconnect) gets the grace first (see sweep).
      if (control.noViewerSince !== undefined && Date.now() - control.noViewerSince >= limits.reclaimNoViewerMs) { endControl(entry, 'agent_reclaimed'); return takeoverStatusOf(browserId, runtimeTabId) }
      // A repeated request keeps its original time, so asking again does not extend the wait.
      if (!control.reclaim) {
        const note = takeoverReason(reason)
        control.reclaim = { at: Date.now(), ...(note ? { reason: note } : {}) }
        entry.declined = undefined
        broadcastStatus(entry)
        notifyControl(entry)
      }
      return takeoverStatusOf(browserId, runtimeTabId)
    },
    waitForControl(browserId, runtimeTabId, { waitMs, signal, untilReclaimSettled = false }) {
      const declinedBefore = browsers.get(browserId)?.declined?.at
      const settled = () => {
        const entry = browsers.get(browserId)
        const control = entry?.control
        if (!control || !control.tabs.includes(runtimeTabId)) return true
        return untilReclaimSettled && (!control.reclaim || (entry.declined !== undefined && entry.declined.at !== declinedBefore))
      }
      const entry = browsers.get(browserId)
      if (closed || !entry || !(waitMs > 0) || signal?.aborted || settled()) return Promise.resolve(takeoverStatusOf(browserId, runtimeTabId))
      // Bounded waits per browser: say so rather than return silently, so the agent does not poll in a loop.
      if (entry.waiters.size >= limits.maxControlWaiters) return Promise.resolve({ ...takeoverStatusOf(browserId, runtimeTabId), waitLimited: true })
      return new Promise<TakeoverStatus>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = () => {
          clearTimeout(timer)
          entry.waiters.delete(check)
          signal?.removeEventListener('abort', finish)
          resolve(takeoverStatusOf(browserId, runtimeTabId))
          forgetIfIdle(entry)
        }
        const check = () => { if (closed || settled()) finish() }
        entry.waiters.add(check)
        timer = setTimeout(finish, Math.min(waitMs, 60_000))
        signal?.addEventListener('abort', finish, { once: true })
      })
    },
    userControls(browserId, runtimeTabId) {
      return !!browsers.get(browserId)?.control?.tabs.includes(runtimeTabId)
    },
    stats: () => ({ tickets: tickets.size, viewers: viewers.size, media: media.size, ...counters }),
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      tickets.clear()
      for (const entry of browsers.values()) clearTimeout(entry.fitTimer)
      for (const viewer of [...viewers]) removeViewer(viewer, 1001, 'Server shutting down', 'server_shutdown')
      for (const ws of [...media, ...pending]) safeClose(ws, 1001, 'Server shutting down')
      for (const entry of browsers.values()) { notifyControl(entry); forgetPings(entry) }
    },
  }
}
