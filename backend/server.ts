import { resolve, sep } from 'node:path'
import type { ServerWebSocket } from 'bun'
import { BrowserBroker } from './broker'
import { handleApi } from './api'
import { pool } from './db'
import { getSessionIdentity } from './auth'
import { authenticateToken, rateLimit } from './security'
import { publicOriginBoundary } from './origins'
import { NativeDataGateway } from './native-data'
import { createForwardingGateway, type ForwardSocketData } from './forwarding'
import { createMcp } from './mcp'
import { cleanupReceipts, markInterruptedReceipts } from './receipts'
import { cleanupPairings } from './pairing'
import { cleanupTabRows, expireIdleSessions, markTabClosed, retireOtherInstances, SESSION_IDLE_MS } from './tabs'
import { TransferLimitError, TransferStore } from './transfers'
import { createLiveRelay, type LiveIssuer, type LiveRelay, type LiveSocketData } from './live'
import { handleWatchApi } from './live-api'
import { disabledLiveRelay, type LiveRelayLike } from './watch'
import { CONTROL_PROTOCOL, MAX_BLOB_BYTES, type ClientHello, type Operation, type RuntimeScope } from '../shared/protocol'

type ControlData = { kind: 'browser'; browserId?: string; authenticating?: boolean; token?: string; instanceId?: string; lastPing: number; lastValidated: number; deadline?: ReturnType<typeof setTimeout> }
type SocketData = ControlData | LiveSocketData | ForwardSocketData
const publicUrl = new URL(process.env.PUBLIC_URL ?? 'http://localhost:3000')
if (process.env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') throw new Error('Production PUBLIC_URL must use HTTPS')
if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash || publicUrl.username || publicUrl.password) throw new Error('PUBLIC_URL must be an origin without credentials or a path')
const origins = { canonical: publicUrl }
const webRoot = resolve(process.env.WEB_ROOT ?? 'dist/web')
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
// Live view (browser-mcp#1) is on unless the operator turns the relay off.
const liveViewSetting = process.env.LIVE_VIEW ?? 'enabled'
if (liveViewSetting !== 'enabled' && liveViewSetting !== 'disabled') throw new Error('LIVE_VIEW must be "enabled" or "disabled"')
const broker = new BrowserBroker(5_000, authorizeScope)
const transfers = new TransferStore()
async function authorizeScope(scope: RuntimeScope): Promise<boolean> {
  const peer = broker.info(scope.browserId)
  if (!peer || peer.instanceId !== scope.instanceId) return false
  const { rowCount } = await pool.query(`SELECT 1 FROM browser_tokens t JOIN mcp_sessions s ON s.browser_id=t.browser_id AND s.token_id=t.id
    WHERE t.id=$1 AND t.browser_id=$2 AND t.kind='mcp' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>now())
    AND s.session_key=$3 AND s.ended_at IS NULL AND s.last_seen_at>now()-($4::bigint*interval '1 millisecond')`, [scope.tokenId, scope.browserId, scope.sessionKey, SESSION_IDLE_MS])
  return rowCount === 1 && broker.info(scope.browserId) === peer
}
const data = new NativeDataGateway(publicUrl.origin, { allowInsecureLoopback: process.env.NODE_ENV !== 'production', authorizeScope })
const forwarding = createForwardingGateway({ publicUrl: publicUrl.origin, authorizeScope, dispatch: async (scope, method, args) => {
  const reply = await broker.command(scope.browserId, method as Operation, args, 15_000, scope)
  if (!reply.ok) throw new Error('Runtime forwarding command failed')
  return reply.result
} })
let credentialEpoch = 0

/** Live-view issuers are revalidated periodically: MCP token not revoked or expired, dashboard session still valid. */
async function liveIssuerValid(issuer: LiveIssuer): Promise<boolean> {
  if (issuer.kind === 'mcp') {
    const { rowCount } = await pool.query("SELECT 1 FROM browser_tokens WHERE id=$1 AND kind='mcp' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())", [issuer.tokenId])
    return Boolean(rowCount)
  }
  const { rowCount } = await pool.query('SELECT 1 FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt" > now()', [issuer.sessionId, issuer.userId])
  return Boolean(rowCount)
}
const relay: LiveRelay | null = liveViewSetting === 'enabled'
  ? createLiveRelay({
    publicUrl,
    authenticateConnectionToken: async token => {
      const auth = await authenticateToken(token, 'connection')
      return auth ? { browserId: auth.browserId } : null
    },
    sendWatch: (browserId, frame) => broker.sendWatch(browserId, frame),
    sendRuntime: (browserId, frame) => broker.sendFrame(browserId, frame),
    issuerValid: liveIssuerValid,
    // Metadata only: that a watch session or takeover started or stopped, never what was shown or typed.
    audit: async (browserId, tool, status) => { await pool.query('INSERT INTO audit_events(browser_id,tool,status) VALUES ($1,$2,$3)', [browserId, tool, status]) },
  })
  : null
const live: LiveRelayLike = relay ?? disabledLiveRelay
const mcp = createMcp({ broker, transfers, data, forwarding, authorizeScope, live: () => live, publicUrl, webRoot })
/** Browser deletion and connection-token rotation: every client of the browser loses its connection and work. */
function disconnectBrowser(browserId: string) { broker.disconnectBrowser(browserId); live.revokeBrowser(browserId) }
/** MCP token revocation ends only that token's sessions, commands and live views. */
async function revokeMcpToken(browserId: string, tokenId: string) {
  relay?.revokeIssuer({ kind: 'mcp', tokenId })
  const result = await mcp.revokeToken(browserId, tokenId).catch(() => ({ disconnect: true }))
  // Fallback for runtimes that cannot end one session, or did not confirm it.
  if (result.disconnect) disconnectBrowser(browserId)
}
const sockets = new Set<ServerWebSocket<SocketData>>()
const controlSockets = new Set<ServerWebSocket<ControlData>>()
const watchTicketRoute = /^\/api\/browsers\/[^/]+\/watch-ticket$/
// The dashboard's own live viewer connects to the relay on this origin (ws:/wss:), listed explicitly for older CSP implementations.
const relayOrigin = (() => { const url = new URL(publicUrl); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; return url.origin })()
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com; connect-src 'self' ${relayOrigin}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
  ...(publicUrl.protocol === 'https:' ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
}
function secure(response: Response): Response {
  for (const [name, value] of Object.entries(securityHeaders)) response.headers.set(name, value)
  if (!response.headers.has('Cache-Control')) response.headers.set('Cache-Control', 'no-store')
  return response
}
function allowedOrigin(origin: string | null) { return !origin || origin === publicUrl.origin }
const bearer = (request: Request) => /^Bearer ([A-Za-z0-9_-]{20,256})$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null
const jsonError = (error: string, status: number) => Response.json({ error }, { status })

async function readBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (Number(request.headers.get('content-length')) > maxBytes) throw new TransferLimitError('Request body too large')
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) { await reader.cancel(); throw new TransferLimitError('Request body too large') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return new Uint8Array(Buffer.concat(chunks))
}

/** Runtime preview exchange. No file transfer or secret vault payloads. */
async function handleRuntimeBlob(request: Request, blobId: string): Promise<Response> {
  const token = bearer(request)
  const auth = token ? await authenticateToken(token, 'connection') : null
  if (!auth) return jsonError('Invalid connection token', 401)
  const instanceId = broker.info(auth.browserId)?.instanceId
  if (!instanceId || request.headers.get('x-runtime-instance') !== instanceId) return jsonError('Runtime instance is not connected', 409)
  rateLimit(`blob:${auth.browserId}`, 2000)
  if (request.method === 'PUT') {
    if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/octet-stream') return jsonError('Content-Type must be application/octet-stream', 415)
    const bytes = await readBytes(request, MAX_BLOB_BYTES)
    try { transfers.putRuntimeBlob(auth.browserId, instanceId, blobId, bytes, request.headers.get('x-content-sha256')) }
    catch (error) { return jsonError(error instanceof TransferLimitError ? error.message : 'Invalid blob', error instanceof TransferLimitError ? 413 : 400) }
    return new Response(null, { status: 204 })
  }
  return new Response(null, { status: 405, headers: { Allow: 'PUT' } })
}

function parseHello(value: unknown): ClientHello | undefined {
  if (!value || typeof value !== 'object') return undefined
  const hello = value as Record<string, unknown>
  const strings = (items: unknown) => Array.isArray(items) && items.length <= 200 && items.every(item => typeof item === 'string' && item.length <= 100)
  if (hello.protocol !== CONTROL_PROTOCOL || typeof hello.version !== 'string' || hello.version.length > 40 || typeof hello.instanceId !== 'string' || !/^[A-Za-z0-9-]{8,100}$/.test(hello.instanceId) || !strings(hello.operations) || !strings(hello.capabilities)) return undefined
  const liveView = hello.liveView && typeof hello.liveView === 'object' ? { enabled: (hello.liveView as { enabled?: unknown }).enabled === true } : undefined
  return { protocol: hello.protocol, version: hello.version, instanceId: hello.instanceId, operations: hello.operations as string[], capabilities: hello.capabilities as string[], liveView }
}

broker.onEvent((browserId, event) => {
  if (event.event === 'tab_closed' && typeof event.tabId === 'string') {
    const instanceId = broker.info(browserId)?.instanceId
    if (instanceId) void markTabClosed(browserId, instanceId, event.tabId).catch(() => undefined)
    return
  }
  live.onRuntimeEvent(browserId, event)
})
// Answers to the live relay's pings, which tell it that the runtime has reported a takeover (!803).
broker.onPong(browserId => live.onRuntimePong(browserId))
broker.onConnection((browserId, info) => {
  if (!info) {
    live.onRuntimeDisconnected(browserId)
    data.revoke({ browserId })
    forwarding.revoke(scope => scope.browserId === browserId)
    transfers.revoke(browserId)
  }
})

const server = Bun.serve<SocketData>({
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '0.0.0.0',
  // Streaming grants enforce their own 256 MiB budget; previews/API enforce smaller bounds.
  maxRequestBodySize: 256 * 1024 * 1024 + 1024,

  idleTimeout: 120,
  async fetch(request, server) {
    const url = new URL(request.url)
    try {
      if (url.pathname === '/healthz') return secure(Response.json({ ok: true }))
      if (url.pathname === '/readyz') {
        await pool.query('SELECT 1 FROM browsers LIMIT 1')
        return secure(Response.json({ ok: true }))
      }
      // Validate host as well as origin to prevent DNS rebinding. Health probes are exempt.
      const boundary = publicOriginBoundary(request, origins)
      if (boundary) return secure(boundary)
      if (url.pathname === '/api/forward/v1') {
        const response = await forwarding.upgrade(request, server)
        return response ? secure(response) : undefined as unknown as Response
      }
      if (url.pathname.startsWith('/api/native-data/')) return secure(await data.handle(request) ?? jsonError('Not found', 404))
      const blobMatch = new RegExp(`^/api/runtime/blobs/(${uuid})$`, 'i').exec(url.pathname)
      const origin = request.headers.get('origin')
      // The live-view viewer socket runs inside MCP Apps sandboxes on host origins; single-use view tickets are its only authority.
      if (url.pathname === '/ws/watch') {
        if (!relay) return secure(jsonError('Live view is not available on this server', 404))
        const response = relay.upgradeViewer(request, server)
        return response ? secure(response) : undefined as unknown as Response
      }
      if (!allowedOrigin(origin)) return secure(Response.json({ error: 'Origin not allowed' }, { status: 403 }))
      if (url.pathname === '/ws/browser') {
        if (request.method !== 'GET' || url.search) return secure(Response.json({ error: 'Invalid WebSocket request' }, { status: 400 }))
        if (controlSockets.size >= 1000) return secure(Response.json({ error: 'Connection limit reached' }, { status: 503 }))
        if (server.upgrade(request, { data: { kind: 'browser', lastPing: Date.now(), lastValidated: 0 } })) return undefined as unknown as Response
        return secure(Response.json({ error: 'WebSocket upgrade required' }, { status: 426 }))
      }
      if (url.pathname === '/ws/browser/media') {
        if (!relay) return secure(jsonError('Live view is not available on this server', 404))
        const response = relay.upgradeMedia(request, server)
        return response ? secure(response) : undefined as unknown as Response
      }
      if (blobMatch) return secure(await handleRuntimeBlob(request, blobMatch[1]!.toLowerCase()))
      const mcpMatch = new RegExp(`^/b/(${uuid})/mcp$`, 'i').exec(url.pathname)
      if (mcpMatch) return secure(await mcp.handle(request, mcpMatch[1]!.toLowerCase()))
      if (watchTicketRoute.test(url.pathname)) {
        if (!relay) return secure(jsonError('Live view is not available on this server', 404))
        const session = request.method === 'POST' ? await getSessionIdentity(request) : null
        return secure(await handleWatchApi(request, relay, session, publicUrl) ?? jsonError('Not found', 404))
      }
      const api = await handleApi(request, { isConnected: broker.isConnected, disconnectBrowser, revokeMcpToken, runtimeInfo: broker.info })
      if (api) return secure(api)
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/b/') || !['GET', 'HEAD'].includes(request.method)) return secure(Response.json({ error: 'Not found' }, { status: 404 }))
      const path = resolve(webRoot, `.${decodeURIComponent(url.pathname)}`)
      if (path !== webRoot && !path.startsWith(webRoot + sep)) return secure(new Response('Not found', { status: 404 }))
      const asset = Bun.file(path)
      if (path !== webRoot && await asset.exists()) return secure(new Response(request.method === 'HEAD' ? null : asset, { headers: { 'Content-Type': asset.type } }))
      const index = Bun.file(resolve(webRoot, 'index.html'))
      if (!await index.exists()) return secure(new Response('Frontend not built. Run bun run build or use the Vite development server.', { status: 503 }))
      return secure(new Response(request.method === 'HEAD' ? null : index, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && (error as { status: number }).status === 429) return secure(Response.json({ error: 'Too many requests; try again later' }, { status: 429 }))
      // Deliberately do not log requests or exception details that may contain secrets.
      console.error('Request failed', error instanceof Error ? error.name : 'UnknownError')
      return secure(Response.json({ error: 'Request failed' }, { status: 500 }))
    }
  },
  websocket: {
    maxPayloadLength: 2 * 1024 * 1024,
    backpressureLimit: 1024 * 1024,
    closeOnBackpressureLimit: true,
    idleTimeout: 60,
    open(ws) {
      sockets.add(ws)
      if ('forward' in ws.data) { forwarding.websocket.open(ws as ServerWebSocket<ForwardSocketData>); return }
      if (ws.data.kind !== 'browser') { relay?.websocket.open(ws as ServerWebSocket<LiveSocketData>); return }
      const control = ws as ServerWebSocket<ControlData>
      controlSockets.add(control)
      control.data.deadline = setTimeout(() => { if (!control.data.browserId) ws.close(4401, 'Authentication timeout') }, 5000)
    },
    async message(ws, raw) {
      if ('forward' in ws.data) { forwarding.websocket.message(ws as ServerWebSocket<ForwardSocketData>, raw); return }
      if (ws.data.kind !== 'browser') { relay?.websocket.message(ws as ServerWebSocket<LiveSocketData>, raw); return }
      const control = ws as ServerWebSocket<ControlData>
      try {
        const message = JSON.parse(typeof raw === 'string' ? raw : raw.toString())
        if (!message || typeof message !== 'object') { ws.close(4400, 'Invalid message'); return }
        if (!control.data.browserId) {
          if (control.data.authenticating || message.type !== 'auth' || typeof message.token !== 'string' || message.token.length > 256) { ws.close(4401, 'Authentication required'); return }
          control.data.authenticating = true
          const auth = await authenticateToken(message.token, 'connection')
          if (!auth || !sockets.has(ws)) { ws.close(4401, 'Invalid connection token'); return }
          clearTimeout(control.data.deadline)
          const hello = parseHello(message.client)
          if (!hello) { ws.close(4400, 'Native protocol version mismatch'); return }
          control.data.browserId = auth.browserId
          control.data.token = message.token
          control.data.instanceId = hello?.instanceId
          control.data.lastValidated = Date.now()
          broker.connect(auth.browserId, ws, hello)
          await pool.query('UPDATE browsers SET last_seen_at=now() WHERE id=$1', [auth.browserId])
          if (hello) await retireOtherInstances(auth.browserId, hello.instanceId)
          const epoch = ++credentialEpoch
          ws.send(JSON.stringify({ type: 'ready', browserId: auth.browserId, protocol: CONTROL_PROTOCOL, credentialEpoch: epoch, limits: { maxControlFrameBytes: 2 * 1024 * 1024, maxResultJsonBytes: 1_800_000, maxBlobBytes: MAX_BLOB_BYTES } }))
          relay?.onRuntimeHello(auth.browserId, hello, { instanceId: hello.instanceId, credentialEpoch: epoch, token: message.token })
          if (hello) {
            // Temporary tabs of sessions that ended while the runtime was away.
            setTimeout(() => { void mcp.sweepTemporaryTabs(auth.browserId).catch(() => undefined) }, 1000)
          }
          return
        }
        control.data.lastPing = Date.now()
        if (message.type === 'ping') {
          if (Date.now() - control.data.lastValidated > 15_000) {
            if (!await authenticateToken(control.data.token!, 'connection', control.data.browserId)) { broker.disconnectBrowser(control.data.browserId); live.revokeBrowser(control.data.browserId); return }
            control.data.lastValidated = Date.now()
            await pool.query('UPDATE browsers SET last_seen_at=now() WHERE id=$1', [control.data.browserId])
          }
          ws.send(JSON.stringify({ type: 'pong' }))
        } else broker.receive(ws, message)
      } catch { ws.close(4400, 'Invalid browser message') }
    },
    close(ws) {
      sockets.delete(ws)
      if ('forward' in ws.data) { forwarding.websocket.close(ws as ServerWebSocket<ForwardSocketData>); return }
      if (ws.data.kind !== 'browser') { relay?.websocket.close(ws as ServerWebSocket<LiveSocketData>); return }
      const control = ws as ServerWebSocket<ControlData>
      controlSockets.delete(control)
      clearTimeout(control.data.deadline)
      if (control.data.browserId) broker.detach(control.data.browserId, ws)
      control.data.token = undefined
    },
    drain(ws) {
      if ('forward' in ws.data) return
      if (ws.data.kind !== 'browser') relay?.websocket.drain(ws as ServerWebSocket<LiveSocketData>)
    },
  },
})
const reaper = setInterval(() => {
  for (const ws of controlSockets) if (Date.now() - ws.data.lastPing > 60_000) ws.close(4000, 'Heartbeat timeout')
}, 20_000)
// Session idle expiry and temporary-tab cleanup (bounded), plus receipt/tab retention.
const sessionJob = setInterval(() => {
  void (async () => {
    const sessions = await expireIdleSessions()
    for (const session of sessions) await mcp.revokeSession(session.browserId, session.tokenId, session.sessionKey)
    for (const browserId of new Set(sessions.map(session => session.browserId))) if (broker.isConnected(browserId)) await mcp.sweepTemporaryTabs(browserId)
    const { rows: invalid } = await pool.query(`SELECT DISTINCT s.browser_id,s.token_id,s.session_key FROM mcp_sessions s JOIN browser_tokens t ON t.id=s.token_id WHERE s.ended_at IS NULL AND (t.revoked_at IS NOT NULL OR t.expires_at<=now()) LIMIT 200`)
    for (const session of invalid) await mcp.revokeSession(session.browser_id, session.token_id, session.session_key)
  })().catch(() => console.error('Session maintenance failed'))
}, Math.max(process.env.NODE_ENV === 'production' ? 10_000 : 200, Number(process.env.SESSION_SWEEP_INTERVAL_MS ?? 60_000)))
const retentionJob = setInterval(() => {
  void Promise.all([cleanupReceipts(), cleanupTabRows(), cleanupPairings()]).catch(() => console.error('Retention cleanup failed'))
}, 10 * 60_000)
const interrupted = await markInterruptedReceipts().catch(() => 0)
if (interrupted) console.log(`Marked ${interrupted} interrupted tool calls as unknown`)
async function shutdown() {
  clearInterval(reaper); clearInterval(sessionJob); clearInterval(retentionJob)
  broker.close()
  live.close()
  transfers.close()
  data.close()
  forwarding.close()
  for (const ws of sockets) ws.close(1001, 'Server shutting down')
  await mcp.close().catch(() => undefined)
  await server.stop(true)
  await pool.end()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
console.log(`Browser MCP listening on port ${server.port}`)
