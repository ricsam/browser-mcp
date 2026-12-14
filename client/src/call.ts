/**
 * One tool call with the client's safety rules: an agent session handle when one is set, an
 * idempotency key on every call that may change something, and automatic retries only where
 * they cannot repeat an effect (the request never reached the server, the call only reads, or
 * the server deduplicates it by its idempotency key).
 */
import { randomUUID } from 'node:crypto'
import { NoResultError, RefusedError } from './errors'
import { HttpError, McpClient, McpError, TransportError, type JsonObject } from './mcp'

export type CallContext = {
  client: McpClient
  agentSession?: string
  signal: AbortSignal
  /** Told when a tool call is in flight, so the first Ctrl-C can wait for it (see main.ts). */
  inflight?: { begin(): void; end(): void }
}
export type CallOptions = { readOnly: boolean; idempotencyKey?: string }
export type CallResult = { result: JsonObject; idempotencyKey?: string }

const RETRY_DELAYS_MS = [1_000, 3_000]
const RETRY_STATUSES = new Set([502, 503, 504, 524])

export async function callTool(context: CallContext, tool: string, args: JsonObject, options: CallOptions): Promise<CallResult> {
  const idempotencyKey = options.idempotencyKey ?? (options.readOnly ? undefined : randomUUID())
  const meta: JsonObject = {
    ...(context.agentSession ? { 'dev.r5d/session': context.agentSession } : {}),
    ...(idempotencyKey ? { 'dev.r5d/idempotency-key': idempotencyKey } : {}),
  }
  for (let attempt = 0; ; attempt++) {
    if (context.signal.aborted) throw new NoResultError(`Interrupted before ${tool} was sent; nothing was done.`, false, true)
    let failure: unknown
    context.inflight?.begin()
    try {
      return { result: await context.client.callTool(tool, args, { meta, signal: context.signal }), idempotencyKey }
    } catch (error) {
      failure = error
    } finally {
      context.inflight?.end()
    }
    const transient = (failure instanceof TransportError && failure.reason === 'network') || (failure instanceof HttpError && RETRY_STATUSES.has(failure.status))
    const safe = (failure instanceof TransportError && !failure.reachedServer) || options.readOnly || idempotencyKey !== undefined
    if (transient && safe && attempt < RETRY_DELAYS_MS.length && !context.signal.aborted) {
      process.stderr.write(`${(failure as Error).message} Retrying${idempotencyKey ? ' with the same idempotency key, so the call cannot run twice' : ''}...\n`)
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
      continue
    }
    throw describeFailure(failure, tool, options.readOnly, idempotencyKey)
  }
}

/** What a failed request means for the caller, as an error main() reports with its exit code. */
export function describeFailure(error: unknown, tool: string, readOnly: boolean, idempotencyKey?: string): Error {
  const again = idempotencyKey ? ` To read its outcome later, repeat the same command with --idempotency-key ${idempotencyKey}.` : ''
  const unknown = readOnly ? ' Reading is safe to repeat.' : ` Its outcome is unknown: it may have taken effect, so observe the page before repeating it.${again}`
  if (error instanceof McpError) {
    // Protocol errors are raised before a call is admitted, except an internal error, which may come later.
    if (error.code === -32603 && error.httpStatus !== 400) return new NoResultError(`The server failed: ${error.message}${unknown}`, !readOnly)
    if (error.code === -32602 && /^Unknown tool/.test(error.message)) return new RefusedError(`This server has no tool ${tool}: it may be another version. browser-mcp-client tools --server lists the tools it has. Nothing was sent to the browser.`)
    if (error.code === -32001) return new RefusedError(`${error.message}. Sign in again with browser-mcp-client login (the browser's owner approves it in the dashboard). Nothing was sent to the browser.`)
    return new RefusedError(`The server refused the request: ${error.message} Nothing was sent to the browser.`)
  }
  if (error instanceof HttpError) {
    if (error.status === 401) return new RefusedError(`${error.message} Sign in again with browser-mcp-client login (the browser's owner approves it in the dashboard). Nothing was sent to the browser.`)
    if (error.status >= 500) return new NoResultError(`${error.message}${unknown}`, !readOnly)
    return new RefusedError(`${error.message} Nothing was sent to the browser.`)
  }
  if (error instanceof TransportError) {
    if (!error.reachedServer) return new RefusedError(`${error.message} Nothing was sent.`)
    // The server passes a cancelled call on to the runtime, which then holds later calls back.
    if (error.reason === 'aborted') return new NoResultError(`${error.message}${unknown} The server cancels the call in the browser's runtime, which then refuses further calls until that operation is recovered: check browser-mcp-client runtime-health.`, !readOnly, true)
    return new NoResultError(`${error.message}${unknown}`, !readOnly)
  }
  return error instanceof Error ? error : new Error(String(error))
}
