/**
 * Isolated browser sessions (!758, after r5d-browser's !440). The native runtime runs one
 * Chrome per named session, each with its own profile, so an agent can be signed in to the
 * same site as several accounts at once. Agents create, list and end sessions and open tabs
 * in them; every other tool addresses a tab, whose ID names its session implicitly.
 *
 * Shared by the server's preflight and the native runtime: no browser or Node imports.
 */

/** Advertised by a native runtime that runs browser sessions. */
export const BROWSER_SESSIONS_CAPABILITY = 'browser-sessions.v1'

/** The session every browser has: its own profile, as before sessions. Its ID and its name. It cannot be ended. */
export const DEFAULT_BROWSER_SESSION = 'default'
/** Sessions a browser holds besides the default. Each running one is a Chrome of its own. */
export const MAX_BROWSER_SESSIONS = 20
/** A session's Chrome that has had no tabs this long is stopped to save memory; it starts again on its next tab. */
export const BROWSER_SESSION_IDLE_STOP_MS = 10 * 60_000

/** The operations that address the browser's sessions rather than a tab. */
export const BROWSER_SESSION_OPERATIONS = ['create_session', 'list_sessions', 'end_session'] as const
export type BrowserSessionOperation = (typeof BROWSER_SESSION_OPERATIONS)[number]
export const isBrowserSessionOperation = (value: string): value is BrowserSessionOperation =>
  (BROWSER_SESSION_OPERATIONS as readonly string[]).includes(value)

/** How a tab or result names its session. */
export type BrowserSessionLabel = { id: string; name: string }

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const isBrowserSessionId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/** Why a new session cannot have this name, or null. Names are unique per browser without regard to case. */
export function browserSessionNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !NAME.test(name))
    return 'A session name is 1 to 40 letters, digits, dots, hyphens or underscores, starting with a letter or digit, such as "alice".'
  if (name.toLowerCase() === DEFAULT_BROWSER_SESSION) return '"default" names the browser\'s own session, which always exists; choose another name.'
  if (ID.test(name.toLowerCase())) return 'A session name cannot look like a session ID; choose a name such as "alice".'
  return null
}

/** A reference to an existing session: its name (without regard to case) or its ID. */
export const isBrowserSessionReference = (value: unknown): value is string => typeof value === 'string' && (NAME.test(value) || ID.test(value))
export const BROWSER_SESSION_REFERENCE_PROBLEM = 'session names a browser session by its name or ID, as browser_list_sessions lists them, such as "alice"; omit it for the default session.'
