import { z } from 'zod'
import type { ClientHello, ControlFrame, EventFrame, InputFrame, Operation, PingFrame, WatchFrame, RuntimeScope } from '../shared/protocol'
import { CONTROL_PROTOCOL } from '../shared/protocol'

export interface BrowserPeer { send(data: string): unknown; close(code?: number, reason?: string): unknown }

/** Validated native runtime capability advertisement. */
export type PeerInfo = {
  protocol: number
  version: string
  instanceId: string
  operations: ReadonlySet<string>
  capabilities: ReadonlySet<string>
  liveView: boolean
  connectedAt: number
}

const blobRef = z.object({
  blobId: z.string().uuid(),
  role: z.enum(['screenshot', 'screenshot_file', 'export', 'artifact']),
  name: z.string().max(255),
  mimeType: z.string().max(200),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
const replySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.record(z.string(), z.unknown()), blobs: z.array(blobRef).max(40).optional(), outcome: z.enum(['completed', 'unknown']).optional() }),
  z.object({
    ok: z.literal(false),
    outcome: z.enum(['not_dispatched', 'failed', 'unknown']),
    error: z.object({ code: z.string().max(100), message: z.string().max(4000) }),
    result: z.record(z.string(), z.unknown()).optional(),
  }),
])
export type RuntimeReply = z.infer<typeof replySchema>
export type ReplyBlob = z.infer<typeof blobRef>

/** The command never reached the runtime: nothing can have been dispatched (pre-admission). */
export class CommandNotSent extends Error { readonly code: string; constructor(code: string, message: string) { super(message); this.code = code } }
/** The command was sent but no result arrived (disconnect, timeout, invalid reply): the effect is unknown. */
export class CommandOutcomeUnknown extends Error { readonly code: string; constructor(code: string, message: string) { super(message); this.code = code } }

export type CommandOptions = { signal?: AbortSignal; queueWaitMs?: number; /** Trusted server cleanup only; never taken from tool arguments. Rechecks exact temporary-tab eligibility. */ authorizeCleanup?: () => Promise<boolean> }
type Pending = {
  peer: BrowserPeer; browserId: string; scope: RuntimeScope; op: Operation; control: boolean
  deadlineAt: number; cancelled: boolean; cancelReason?: 'deadline' | 'caller'; revalidate: boolean; checkStarted: boolean; authorizeCleanup?: () => Promise<boolean>
  resolve(value: RuntimeReply): void; reject(error: Error): void
  timer: ReturnType<typeof setTimeout>; deadlineTimer?: ReturnType<typeof setTimeout>; removeAbort?: () => void
}
const MAX_PENDING_PER_BROWSER = 32
const MAX_CONTROL_PENDING = 8
const CONTROL_OPERATIONS = new Set<Operation>(['runtime_health', 'runtime_recover', 'session_end'])

/** Process-local routing: deployment intentionally restricts the server to one replica. */
export class BrowserBroker {
  private peers = new Map<string, { peer: BrowserPeer; info: PeerInfo }>()
  private pending = new Map<string, Pending>()
  // Timed-out authorization callbacks may still be running. Keep a separate
  // lifetime bound, rather than freeing their capacity when the caller expires.
  private authorizationQueries = 0
  private eventListeners = new Set<(browserId: string, event: EventFrame) => void>()
  private pongListeners = new Set<(browserId: string) => void>()
  private connectionListeners = new Set<(browserId: string, info: PeerInfo | undefined) => void>()
  constructor(private readonly graceMs = 5_000, private readonly authorizeScope?: (scope: RuntimeScope) => Promise<boolean>) {}

  private forget(id: string, pending: Pending) {
    clearTimeout(pending.timer)
    clearTimeout(pending.deadlineTimer)
    pending.removeAbort?.()
    this.pending.delete(id)
  }
  private cancel(id: string, pending: Pending, reason: 'deadline' | 'caller' = 'caller') {
    if (this.pending.get(id) !== pending || (pending.cancelled && !(pending.cancelReason === 'deadline' && reason === 'caller'))) return
    pending.cancelled = true; pending.cancelReason = reason
    try { pending.peer.send(JSON.stringify({ type: 'cancel', id, reason })) } catch { /* Result deadline still bounds settlement. */ }
  }
  private async checkDispatch(id: string, pending: Pending) {
    // One authorization query/response per command; duplicate checks cannot amplify DB work.
    if (!pending.revalidate || pending.checkStarted) return
    pending.checkStarted = true
    let allowed = false
    if (!pending.cancelled && Date.now() < pending.deadlineAt && this.authorizationQueries < 64) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        this.authorizationQueries++
        const query = Promise.resolve().then(() => pending.authorizeCleanup ? pending.authorizeCleanup() : this.authorizeScope?.(pending.scope) ?? false)
          .then(value => value === true, () => false).finally(() => this.authorizationQueries--)
        allowed = await Promise.race([
          query,
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.min(5_000, Math.max(0, pending.deadlineAt - Date.now()))) }),
        ])
      } catch { /* Authorization errors fail closed. */ }
      finally { clearTimeout(timer) }
    }
    if (this.pending.get(id) !== pending || this.peers.get(pending.browserId)?.peer !== pending.peer) return
    allowed = allowed && !pending.cancelled && Date.now() < pending.deadlineAt
    try { pending.peer.send(JSON.stringify({ type: 'dispatch_ready', id, allowed })) } catch { /* Never retry a readiness response. */ }
  }

  isConnected = (id: string) => this.peers.has(id)
  info = (id: string): PeerInfo | undefined => this.peers.get(id)?.info
  onEvent(listener: (browserId: string, event: EventFrame) => void) { this.eventListeners.add(listener); return () => this.eventListeners.delete(listener) }
  /** The current runtime of a browser answered a ping the server sent it (sendFrame). */
  onPong(listener: (browserId: string) => void) { this.pongListeners.add(listener); return () => this.pongListeners.delete(listener) }
  onConnection(listener: (browserId: string, info: PeerInfo | undefined) => void) { this.connectionListeners.add(listener); return () => this.connectionListeners.delete(listener) }

  connect(id: string, peer: BrowserPeer, hello: ClientHello) {
    if (!hello || hello.protocol !== CONTROL_PROTOCOL) throw new CommandNotSent('protocol_mismatch', 'A compatible native runtime is required')
    this.disconnectBrowser(id)
    const info: PeerInfo = { protocol: hello.protocol, version: hello.version, instanceId: hello.instanceId, operations: new Set(hello.operations), capabilities: new Set(hello.capabilities), liveView: hello.liveView?.enabled === true, connectedAt: Date.now() }
    this.peers.set(id, { peer, info })
    for (const listener of this.connectionListeners) { try { listener(id, info) } catch { /* ignore */ } }
  }
  disconnectBrowser = (id: string) => {
    const entry = this.peers.get(id)
    if (entry) {
      this.detach(id, entry.peer)
      entry.peer.close(4001, 'Browser connection replaced or revoked')
    }
  }
  detach(id: string, peer: BrowserPeer) {
    if (this.peers.get(id)?.peer !== peer) return
    this.peers.delete(id)
    for (const [key, pending] of this.pending) {
      if (pending.peer !== peer) continue
      this.forget(key, pending)
      pending.reject(new CommandOutcomeUnknown('browser_disconnected', 'The browser disconnected after the command was sent; its outcome is unknown.'))
    }
    for (const listener of this.connectionListeners) { try { listener(id, undefined) } catch { /* ignore */ } }
  }
  /**
   * Settle the pending commands that one revoked MCP token sent, keeping the
   * connection and every other token's commands. Their outcome is unknown:
   * the runtime may have started them, so they must never be replayed.
   * Session teardown and server-selected cleanup commands are kept, because
   * they deliberately run after revocation. No cancel frame is sent: the
   * runtime settles the token's work through session_end, which is scoped,
   * whereas a cancel of an active operation interrupts the whole runtime queue.
   */
  failToken(browserId: string, tokenId: string): number {
    let failed = 0
    for (const [key, pending] of this.pending) {
      if (pending.browserId !== browserId || pending.scope.tokenId !== tokenId || pending.op === 'session_end' || pending.authorizeCleanup) continue
      this.forget(key, pending)
      pending.reject(new CommandOutcomeUnknown('token_revoked', 'The MCP token was revoked after the command was sent; its outcome is unknown. Do not replay the operation.'))
      failed++
    }
    return failed
  }
  receive(peer: BrowserPeer, message: unknown) {
    if (!message || typeof message !== 'object') return
    const value = message as Record<string, unknown>
    const browserId = [...this.peers].find(([, entry]) => entry.peer === peer)?.[0]
    if (value.type === 'event') {
      if (browserId && typeof value.event === 'string') for (const listener of this.eventListeners) { try { listener(browserId, value as EventFrame) } catch { /* ignore */ } }
      return
    }
    if (value.type === 'pong') {
      if (browserId) for (const listener of this.pongListeners) { try { listener(browserId) } catch { /* ignore */ } }
      return
    }
    if (value.type === 'dispatch_check' && typeof value.id === 'string') {
      const pending = this.pending.get(value.id)
      if (pending?.peer === peer) void this.checkDispatch(value.id, pending)
      return
    }
    if (value.type !== 'result' || typeof value.id !== 'string') return
    const pending = this.pending.get(value.id)
    if (!pending || pending.peer !== peer) return // Other browsers cannot spoof results.
    this.forget(value.id, pending)
    const { type: _type, id: _id, ...reply } = value
    const parsed = replySchema.safeParse(reply)
    if (parsed.success) pending.resolve(parsed.data)
    else pending.reject(new CommandOutcomeUnknown('invalid_browser_result', 'The browser sent an invalid result; the outcome is unknown.'))
  }
  /**
   * Send one command. Rejects with CommandNotSent when nothing was dispatched and
   * CommandOutcomeUnknown when the command was sent but no valid result arrived.
   */
  command(browserId: string, op: Operation, args: Record<string, unknown>, timeoutMs: number, scope: RuntimeScope, options: CommandOptions = {}): Promise<RuntimeReply> {
    if (options.signal?.aborted) return Promise.reject(new CommandNotSent('command_cancelled', 'The caller cancelled before the command was sent.'))
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new CommandNotSent('invalid_deadline', 'A positive finite command timeout is required.'))
    const entry = this.peers.get(browserId)
    if (!entry) return Promise.reject(new CommandNotSent('browser_offline', 'Browser is offline. Open Chrome and connect the Browser MCP runtime.'))
    if (!entry.info.operations.has(op)) return Promise.reject(new CommandNotSent('runtime_update_required', `The connected runtime (${entry.info.version}) does not support ${op}. Update the Browser MCP runtime; no action was sent.`))
    if (scope.browserId !== browserId || scope.instanceId !== entry.info.instanceId) return Promise.reject(new CommandNotSent('stale_runtime', 'Runtime generation changed; no action was sent.'))
    const control = CONTROL_OPERATIONS.has(op)
    if ([...this.pending.values()].filter(p => p.browserId === browserId && p.control === control).length >= (control ? MAX_CONTROL_PENDING : MAX_PENDING_PER_BROWSER))
      return Promise.reject(new CommandNotSent('too_many_commands', 'Browser has too many pending commands; retry after they finish.'))
    const id = crypto.randomUUID(), deadlineAt = Date.now() + timeoutMs
    const queueCapable = entry.info.capabilities.has('runtime-queue.v1')
    // Session teardown deliberately follows server revocation, so it must remain executable.
    const revalidate = queueCapable && op !== 'session_end'
    const queueWaitMs = Math.min(5_000, Math.max(0, Number.isFinite(options.queueWaitMs) ? options.queueWaitMs! : 5_000))
    return new Promise<RuntimeReply>((resolve, reject) => {
      const expire = (code: string) => {
        if (this.pending.get(id) !== pending) return
        this.cancel(id, pending, code === 'browser_timeout' ? 'deadline' : 'caller')
        this.forget(id, pending)
        reject(new CommandOutcomeUnknown(code, 'The browser did not confirm a terminal result; execution or cancellation is unconfirmed. Do not replay the operation.'))
      }
      const pending: Pending = {
        peer: entry.peer, browserId, scope: { ...scope }, op, control, deadlineAt, revalidate, checkStarted: false, cancelled: false, resolve, reject, authorizeCleanup: op === 'close_tab' ? options.authorizeCleanup : undefined,
        timer: setTimeout(() => expire('browser_timeout'), timeoutMs + this.graceMs),
      }
      this.pending.set(id, pending)
      pending.deadlineTimer = setTimeout(() => this.cancel(id, pending, 'deadline'), timeoutMs)
      const abort = () => {
        this.cancel(id, pending)
        clearTimeout(pending.timer)
        pending.timer = setTimeout(() => expire('command_cancelled'), Math.min(this.graceMs, Math.max(0, deadlineAt + this.graceMs - Date.now())))
      }
      options.signal?.addEventListener('abort', abort, { once: true })
      pending.removeAbort = () => options.signal?.removeEventListener('abort', abort)
      try {
        entry.peer.send(JSON.stringify({ type: 'command', id, op, args, timeoutMs, scope: pending.scope, ...(queueCapable ? { deadlineAt, queueWaitMs, revalidate } : {}) }))
      } catch {
        this.forget(id, pending)
        reject(new CommandNotSent('browser_unavailable', 'Browser connection unavailable; no action was sent.'))
      }
    })
  }
  sendWatch(browserId: string, frame: WatchFrame): boolean { return this.sendFrame(browserId, frame) }
  /** Live-view frames, and the live relay's pings, on the control socket, ordered with commands. False when the browser is not connected. */
  sendFrame(browserId: string, frame: WatchFrame | ControlFrame | InputFrame | PingFrame): boolean {
    const entry = this.peers.get(browserId)
    if (!entry) return false
    try { entry.peer.send(JSON.stringify(frame)); return true } catch { return false }
  }
  close() { for (const id of [...this.peers.keys()]) this.disconnectBrowser(id) }
}
