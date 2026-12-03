/**
 * Dashboard route for live view (browser-mcp#1):
 *
 *   POST /api/browsers/:id/watch-ticket   ->  { ticket, expiresAt, relayUrl }
 *
 * Cookie-authenticated and same-origin only; the caller must own the browser.
 * The ticket is short-lived and single-use; its viewer can watch the streamed
 * tab and, in takeover, control it. The dashboard sends it in the viewer
 * WebSocket's first message (never in a URL).
 */
import type { LiveRelay } from './live'
import { pool } from './db'

export type WatchSession = { userId: string; sessionId: string }
export type OwnsBrowser = (browserId: string, userId: string) => Promise<boolean>

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const route = /^\/api\/browsers\/([^/]+)\/watch-ticket$/
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } })

export const ownsBrowserInDatabase: OwnsBrowser = async (browserId, userId) => {
  const { rowCount } = await pool.query('SELECT 1 FROM browsers WHERE id=$1 AND user_id=$2', [browserId, userId])
  return Boolean(rowCount)
}

// Process-local limiter (single replica), keyed by user.
const issued = new Map<string, { start: number; count: number }>()
function limited(userId: string, maximum = 30, windowMs = 60_000): boolean {
  const now = Date.now()
  if (issued.size > 10_000) for (const [key, value] of issued) if (value.start + windowMs <= now) issued.delete(key)
  let state = issued.get(userId)
  if (!state || state.start + windowMs <= now) { state = { start: now, count: 0 }; issued.set(userId, state) }
  return ++state.count > maximum
}

/**
 * Returns null when the path is not the watch-ticket route. `session` is the
 * signed-in dashboard session (null when signed out); its id is bound into the
 * ticket's issuer so the relay can end the view when the session ends.
 */
export async function handleWatchApi(request: Request, relay: LiveRelay, session: WatchSession | null, publicUrl: URL, ownsBrowser: OwnsBrowser = ownsBrowserInDatabase): Promise<Response | null> {
  const match = route.exec(new URL(request.url).pathname)
  if (!match) return null
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  // Same-origin only (defense in depth; api.ts also checks mutations).
  if (request.headers.get('origin') !== publicUrl.origin || request.headers.get('sec-fetch-site') === 'cross-site') return json({ error: 'Same-origin request required' }, 403)
  if (!session) return json({ error: 'Authentication required' }, 401)
  const browserId = match[1]!
  if (!uuid.test(browserId) || !await ownsBrowser(browserId, session.userId)) return json({ error: 'Browser not found' }, 404)
  if (limited(session.userId)) return json({ error: 'Too many requests; try again later' }, 429)
  const grant = relay.issueTicket({ browserId, issuer: { kind: 'dashboard', userId: session.userId, sessionId: session.sessionId } })
  return json(grant)
}
