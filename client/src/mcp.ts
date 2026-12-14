/**
 * A minimal MCP client for one Browser MCP endpoint (`https://<server>/b/<browser-id>/mcp`):
 * JSON-RPC over Streamable HTTP, stateless, one request per HTTP POST. It speaks protocol
 * revision 2026-07-28 (the per-request `_meta` envelope and its standard headers) and falls
 * back to claim-less 2025-era requests for a server that refuses that revision. Replies are
 * JSON or an SSE stream; anything else is reported, never guessed at.
 */

export const PROTOCOL_VERSION = '2026-07-28'
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
const CLIENT_INFO_KEY = 'io.modelcontextprotocol/clientInfo'
/** JSON-RPC error code for an unsupported protocol revision (2026-07-28). */
const UNSUPPORTED_PROTOCOL_VERSION = -32022
/** Upper bound on one reply: a screenshot is at most 5 MiB of base64, an outline 200,000 characters. */
const MAX_REPLY_BYTES = 64 * 1024 * 1024
/** How long one request may take: tool calls are bounded by the server (45 s, plus queueing). */
export const REQUEST_TIMEOUT_MS = 150_000

export type McpEndpoint = { url: URL; token: string }
export type JsonObject = Record<string, unknown>

/** A JSON-RPC error the server answered with. */
export class McpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown, readonly httpStatus?: number) { super(message) }
}
/** An HTTP failure without a JSON-RPC answer (a proxy's error page, a wrong URL). */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
/**
 * No answer arrived. reachedServer says whether the request may have reached the server:
 * false only when the connection itself could not be made.
 */
export class TransportError extends Error {
  constructor(message: string, readonly reachedServer: boolean, readonly reason: 'network' | 'timeout' | 'aborted' | 'stream') { super(message) }
}

/** Errors of fetch that occur before a request can reach the server. */
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_INVALID_URL',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_NOT_YET_VALID'])

function causeCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/** A header value for Mcp-Name: as it is when it is plain visible ASCII, otherwise the Base64 sentinel. */
export function mcpHeaderValue(value: string): string {
  if (/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !value.startsWith('=?base64?')) return value
  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

export class McpClient {
  private legacy = false
  constructor(private readonly endpoint: McpEndpoint, private readonly clientInfo: { name: string; version: string }) {}

  /** The protocol revision this client is using with the server. */
  get protocol(): string { return this.legacy ? '2025 (no per-request envelope)' : PROTOCOL_VERSION }

  async request(method: string, params: JsonObject, options: { meta?: JsonObject; signal?: AbortSignal } = {}): Promise<JsonObject> {
    if (this.legacy) return this.send(method, params, options, true)
    try {
      return await this.send(method, params, options, false)
    } catch (error) {
      // A server without the 2026-07-28 revision refuses the request before handling it.
      if (error instanceof McpError && error.httpStatus === 400 && (error.code === UNSUPPORTED_PROTOCOL_VERSION || /protocol version/i.test(error.message))) {
        this.legacy = true
        return this.send(method, params, options, true)
      }
      throw error
    }
  }

  callTool(name: string, args: JsonObject, options: { meta?: JsonObject; signal?: AbortSignal } = {}): Promise<JsonObject> {
    return this.request('tools/call', { name, arguments: args }, options)
  }

  async listTools(options: { signal?: AbortSignal } = {}): Promise<JsonObject[]> {
    const tools: JsonObject[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, options)
      if (Array.isArray(result.tools)) tools.push(...result.tools as JsonObject[])
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (!cursor) break
    }
    return tools
  }

  private async send(method: string, params: JsonObject, options: { meta?: JsonObject; signal?: AbortSignal }, legacy: boolean): Promise<JsonObject> {
    const id = 1
    const envelope = legacy ? {} : {
      [PROTOCOL_VERSION_KEY]: PROTOCOL_VERSION,
      [CLIENT_CAPABILITIES_KEY]: {},
      [CLIENT_INFO_KEY]: this.clientInfo,
    }
    const meta = { ...envelope, ...(options.meta ?? {}) }
    const body = { jsonrpc: '2.0', id, method, params: { ...params, ...(Object.keys(meta).length ? { _meta: meta } : {}) } }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.endpoint.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    if (!legacy) {
      headers['MCP-Protocol-Version'] = PROTOCOL_VERSION
      headers['Mcp-Method'] = method
      const name = method === 'tools/call' || method === 'prompts/get' ? params.name : method === 'resources/read' ? params.uri : undefined
      if (typeof name === 'string') headers['Mcp-Name'] = mcpHeaderValue(name)
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let response: Response
    try {
      response = await fetch(this.endpoint.url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal })
    } catch (error) {
      // A redirect is refused before anything is sent on: the server did not handle the request.
      if (!signal.aborted && /redirect/i.test(`${(error as Error)?.message} ${((error as Error)?.cause as Error | undefined)?.message ?? ''}`))
        throw new HttpError(308, 'The server answered with a redirect. Use the exact MCP URL the dashboard shows (https, the server\'s public host).')
      throw transportError(error, signal, options.signal)
    }
    try {
      return await this.readReply(response, id, signal)
    } catch (error) {
      if (error instanceof McpError || error instanceof HttpError || error instanceof TransportError) throw error
      throw transportError(error, signal, options.signal, true)
    }
  }

  private async readReply(response: Response, id: number, signal: AbortSignal): Promise<JsonObject> {
    const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {})
      throw new HttpError(401, 'The server refused the MCP token: it is invalid, expired or revoked, or it belongs to another browser.')
    }
    let message: unknown
    if (type === 'text/event-stream' && response.ok) message = await readSse(response, id, signal)
    else if (type === 'application/json') {
      const text = await readBounded(response)
      try { message = JSON.parse(text) } catch { throw new HttpError(response.status, `The server answered HTTP ${response.status} with malformed JSON.`) }
    } else {
      await response.body?.cancel().catch(() => {})
      if (response.status === 404) throw new HttpError(404, 'No MCP endpoint at this URL (HTTP 404). Use the /b/<browser-id>/mcp URL the dashboard shows for the browser.')
      throw new HttpError(response.status, `The server answered HTTP ${response.status}${type ? ` (${type})` : ''} instead of an MCP reply.`)
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new HttpError(response.status, `The server answered HTTP ${response.status} without a JSON-RPC message.`)
    const reply = message as { error?: { code?: unknown; message?: unknown; data?: unknown }; result?: unknown }
    if (reply.error && typeof reply.error === 'object') {
      const code = typeof reply.error.code === 'number' ? reply.error.code : -32603
      throw new McpError(code, typeof reply.error.message === 'string' ? reply.error.message : 'The server returned an error.', reply.error.data, response.status)
    }
    if (!response.ok) throw new HttpError(response.status, `The server answered HTTP ${response.status}.`)
    const result = reply.result
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new HttpError(response.status, 'The server returned no result.')
    const resultType = (result as JsonObject).resultType
    if (resultType !== undefined && resultType !== 'complete') throw new McpError(-32603, `The server asked for something this client cannot provide (resultType ${JSON.stringify(resultType)}).`)
    return result as JsonObject
  }
}

function transportError(error: unknown, signal: AbortSignal, external: AbortSignal | undefined, afterReply = false): TransportError {
  if (external?.aborted) return new TransportError('Interrupted before the server answered.', true, 'aborted')
  if (signal.aborted) return new TransportError(`No answer within ${REQUEST_TIMEOUT_MS / 1000} seconds.`, true, 'timeout')
  const code = causeCode(error)
  const reached = afterReply || !code || !UNREACHABLE.has(code)
  const detail = code ? ` (${code})` : ''
  return new TransportError(reached ? `The connection failed before the server answered${detail}.` : `Could not connect to the server${detail}.`, reached, afterReply ? 'stream' : 'network')
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_REPLY_BYTES) { await reader.cancel().catch(() => {}); throw new HttpError(response.status, 'The reply exceeds 64 MiB.') }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read an SSE reply until the JSON-RPC response with this id; notifications and comments are skipped. */
async function readSse(response: Response, id: number, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new TransportError('The server opened an empty event stream.', true, 'stream')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = '', data: string[] = [], bytes = 0
  const dispatch = (): unknown => {
    if (!data.length) return undefined
    const payload = data.join('\n')
    data = []
    let message: unknown
    try { message = JSON.parse(payload) } catch { return undefined }
    if (message && typeof message === 'object' && !Array.isArray(message) && (message as { id?: unknown }).id === id && ('result' in message || 'error' in message)) return message
    return undefined
  }
  try {
    for (;;) {
      if (signal.aborted) throw new TransportError('Interrupted while the server was answering.', true, 'stream')
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_REPLY_BYTES) throw new HttpError(response.status, 'The reply exceeds 64 MiB.')
      buffer += decoder.decode(value, { stream: true })
      let newline: number
      while ((newline = buffer.search(/\r\n|\r|\n/)) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + (buffer.startsWith('\r\n', newline) ? 2 : 1))
        if (line === '') { const message = dispatch(); if (message) return message; continue }
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let rest = colon < 0 ? '' : line.slice(colon + 1)
        if (rest.startsWith(' ')) rest = rest.slice(1)
        if (field === 'data') data.push(rest)
      }
    }
    if (buffer) { if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, '')) }
    const message = dispatch()
    if (message) return message
    throw new TransportError('The server closed the event stream without a result.', true, 'stream')
  } finally {
    await reader.cancel().catch(() => {})
  }
}
