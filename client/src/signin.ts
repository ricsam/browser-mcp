/**
 * Sign-in by browser approval: ask the server for an MCP token of the browser an MCP URL names,
 * show where to approve it and a short code, and wait until the browser's owner approves or denies
 * the request in the dashboard. Before approval only the SHA-256 of a random verifier leaves this
 * process; the verifier, which alone redeems the approval, and the token are never printed.
 */
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserOf, checkToken, type TokenScope } from './connection'
import { NoResultError, RefusedError, UsageError } from './errors'

export type SignInRequest = {
  url: URL
  scope: TokenScope
  clientName: string
  expiresInDays: number
  signal: AbortSignal
  /** Where the approval URL, the code and progress go: stderr, never stdout. */
  say: (text: string) => void
}
export type SignInGrant = { token: string; tokenId: string; scope: TokenScope; expiresAt: string; browser: { id: string; name: string } }

const USER_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REQUEST_TIMEOUT_MS = 30_000
const MAX_REPLY_BYTES = 64 * 1024

type Reply = { status: number; body: Record<string, unknown> }

async function post(url: URL, body: object, signal: AbortSignal): Promise<Reply> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  })
  const chunks: Uint8Array[] = []
  let bytes = 0
  if (response.body) {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_REPLY_BYTES) { await reader.cancel().catch(() => {}); break }
      chunks.push(value)
    }
  }
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { parsed = undefined }
  return { status: response.status, body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {} }
}

const message = (reply: Reply) => typeof reply.body.error === 'string' ? reply.body.error.slice(0, 500) : `HTTP ${reply.status}`
const cancelled = () => new NoResultError('Cancelled; nothing was saved. The sign-in request expires on its own.', false, true)

function connectionFailure(error: unknown, origin: string): Error {
  const code = (error as { cause?: { code?: unknown } })?.cause?.code
  const detail = typeof code === 'string' ? ` (${code})` : ''
  if (/redirect/i.test(`${(error as Error)?.message} ${((error as Error)?.cause as Error | undefined)?.message ?? ''}`))
    return new UsageError(`${origin} answered with a redirect. Use the exact MCP URL the dashboard shows (https, the server's public host).`)
  return new RefusedError(`Could not reach ${origin}${detail}. Nothing was saved.`)
}

function startFailure(reply: Reply, origin: string, browserId: string): Error {
  if (reply.status === 404 && reply.body.code === 'browser_not_found')
    return new UsageError(`${origin} has no browser ${browserId}. Use the MCP URL the dashboard shows for the browser.`)
  if (reply.status === 403 && /host|origin/i.test(String(reply.body.error ?? '')) && !/same-origin/i.test(String(reply.body.error ?? '')))
    return new UsageError(`${origin} refused the request (${message(reply)}): connect to the server's public URL, as the dashboard shows it, or keep the Host header when proxying.`)
  // The sign-in routes answer neither 403 nor a plain 404: a server without them does (it asks unknown
  // POST routes for the dashboard's same-origin proof).
  if (reply.status === 404 || reply.status === 403)
    return new UsageError(`${origin} does not offer sign-in by browser approval: it runs an older Browser MCP server. Create an MCP token for the browser in the dashboard and save it with: browser-mcp-client login --mcp-url <url> --with-token`)
  if (reply.status === 400 || reply.status === 415) return new UsageError(`The server refused the sign-in request: ${message(reply)}`)
  if (reply.status === 429) return new RefusedError(`${message(reply)} Nothing was saved.`)
  return new RefusedError(`The server refused the sign-in request (HTTP ${reply.status}: ${message(reply)}). Nothing was saved.`)
}

/** Ask for a token, show the approval page and code, and wait for the owner's decision. */
export async function signInWithBrowser(request: SignInRequest): Promise<SignInGrant> {
  const { url, scope, clientName, expiresInDays, signal, say } = request
  const { origin, browserId } = browserOf(url)
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('hex')

  let started: Reply
  try { started = await post(new URL('/api/pairing/start', origin), { browserId, clientName, scope, expiresInDays, challenge }, signal) }
  catch (error) { if (signal.aborted) throw cancelled(); throw connectionFailure(error, origin) }
  if (started.status !== 201) throw startFailure(started, origin, browserId)
  const { pairingId, userCode, verificationUrl, expiresIn, interval, tokenExpiresAt } = started.body
  let approvalUrl: URL | undefined
  try { approvalUrl = typeof verificationUrl === 'string' ? new URL(verificationUrl) : undefined } catch { approvalUrl = undefined }
  if (typeof pairingId !== 'string' || !UUID.test(pairingId) || typeof userCode !== 'string' || !USER_CODE.test(userCode)
    || !approvalUrl || approvalUrl.origin !== origin || approvalUrl.search || approvalUrl.hash
    || !Number.isInteger(expiresIn) || (expiresIn as number) < 1 || (expiresIn as number) > 3600
    || !Number.isInteger(interval) || (interval as number) < 1 || (interval as number) > 60)
    throw new RefusedError('The server answered the sign-in request with something this client does not understand. Nothing was saved.')

  const until = typeof tokenExpiresAt === 'string' && Number.isFinite(Date.parse(tokenExpiresAt)) ? ` until ${new Date(tokenExpiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z')}` : ''
  const minutes = Math.round((expiresIn as number) / 60)
  say([
    'To approve this sign-in, open this page where you are signed in to Browser MCP as the browser\'s owner:',
    '',
    `    ${approvalUrl.toString()}`,
    '',
    'and enter the code:',
    '',
    `    ${userCode}`,
    '',
    `It asks for ${scope === 'read' ? 'read-only access (list tabs, read pages)' : 'full control'} to browser ${browserId}${until}, as "${clientName}".`,
    `The code expires in ${minutes} minute${minutes === 1 ? '' : 's'}. Waiting for approval... (Ctrl-C cancels)`,
  ].join('\n'))

  const deadline = Date.now() + (expiresIn as number) * 1000
  let wait = interval as number
  let unreachable = false
  for (;;) {
    try { await sleep(Math.min(wait * 1000, Math.max(0, deadline - Date.now())), undefined, { signal }) } catch { throw cancelled() }
    if (Date.now() >= deadline) throw new RefusedError('The sign-in request expired before it was approved. Nothing was saved; run login again for a new code.')
    let reply: Reply
    try { reply = await post(new URL('/api/pairing/poll', origin), { pairingId, verifier }, signal) }
    catch {
      if (signal.aborted) throw cancelled()
      // The approval can still arrive: keep asking until the request expires.
      if (!unreachable) say(`Could not reach ${origin}; still waiting...`)
      unreachable = true
      continue
    }
    unreachable = false
    if (reply.status === 202) continue
    if (reply.status === 429) { wait = Math.min(60, Number.isInteger(reply.body.interval) ? Math.max(wait, reply.body.interval as number) : wait + 5); continue }
    if (reply.status === 403 && reply.body.code === 'access_denied') throw new RefusedError('The browser\'s owner denied this sign-in. Nothing was saved.')
    if (reply.status === 403 || reply.status === 410) throw new RefusedError(`${message(reply)} Nothing was saved.`)
    if (reply.status >= 400 && reply.status < 500) throw new RefusedError(`The server refused the sign-in (HTTP ${reply.status}: ${message(reply)}). Nothing was saved.`)
    // A server error: the approval can still arrive, so keep asking until the request expires.
    if (reply.status !== 200) continue
    return grantOf(reply, scope, browserId)
  }
}

/** The approved grant, checked; on a reply that does not hold one, no detail of it is repeated. */
function grantOf(reply: Reply, scope: TokenScope, browserId: string): SignInGrant {
  const { token, tokenId, scope: granted, expiresAt, browser } = reply.body
  const named = browser as { id?: unknown; name?: unknown } | undefined
  let checked: string | undefined
  try { checked = typeof token === 'string' ? checkToken(token, 'The approved sign-in') : undefined } catch { checked = undefined }
  if (!checked || typeof tokenId !== 'string' || granted !== scope || typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))
    || typeof named?.id !== 'string' || named.id.toLowerCase() !== browserId || typeof named.name !== 'string')
    throw new RefusedError('The server approved the sign-in but its answer does not hold a usable token for this browser. Nothing was saved; revoke the new token in the dashboard\'s MCP tokens list.')
  return { token: checked, tokenId, scope, expiresAt, browser: { id: named.id, name: named.name } }
}
