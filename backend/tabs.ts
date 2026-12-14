import type { PoolClient } from 'pg'
import { pool, transaction } from './db'

/**
 * Agent sessions and public tab ids.
 *
 * Session identity comes from the host (`_meta["dev.r5d/session"]`, an opaque
 * per-conversation handle) or falls back to one default session per MCP token.
 * A session is active from its latest call until `session_end` or
 * SESSION_IDLE_MS of inactivity. Tabs used by an active session are locked to
 * it; other sessions' calls on such tabs are refused before admission.
 * Temporary tabs of ended or idle sessions are closed by a sweep whenever the
 * extension that owns their Chrome tab id is connected.
 */
export const SESSION_IDLE_MS = Math.max(process.env.NODE_ENV === 'production' ? 60_000 : 1_000, Number(process.env.SESSION_IDLE_TTL_MS ?? 30 * 60_000))
const HANDLE_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

export class TabError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
export type Retention = 'user' | 'temporary' | 'retained'
export type Viewport = { width: number; height: number }
export type TabRow = {
  id: string; browser_id: string; instance_id: string; runtime_tab_id: string; owner_session: string | null; retention: Retention
  viewport: Viewport | null; lock_session: string | null; lock_used_at: Date | null; created_at: Date; closed_at: Date | null
}

/** Host handles are namespaced by authenticated credential, never independent authority. */
export function sessionKeyFor(meta: Record<string, unknown> | undefined, tokenId: string): { key: string } | { error: string } {
  const handle = meta?.['dev.r5d/session']
  if (handle === undefined || handle === null) return { key: `t:${tokenId}` }
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) return { error: '_meta["dev.r5d/session"] must be an opaque handle of 8–128 characters [A-Za-z0-9_-].' }
  return { key: `t:${tokenId}:h:${handle}` }
}

export async function touchSession(browserId: string, sessionKey: string, tokenId: string): Promise<void> {
  await pool.query(
    `INSERT INTO mcp_sessions(browser_id,session_key,token_id) VALUES ($1,$2,$3)
     ON CONFLICT (browser_id,session_key) DO UPDATE SET last_seen_at=now(), ended_at=NULL, end_reason=NULL, token_id=EXCLUDED.token_id`,
    [browserId, sessionKey, tokenId])
}

async function activeSession(client: Pick<PoolClient, 'query'>, browserId: string, sessionKey: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM mcp_sessions WHERE browser_id=$1 AND session_key=$2 AND ended_at IS NULL AND last_seen_at > now() - ($3::bigint * interval '1 millisecond')`,
    [browserId, sessionKey, SESSION_IDLE_MS])
  return rowCount === 1
}

const tabColumns = 'id, browser_id, instance_id, runtime_tab_id, owner_session, retention, viewport, lock_session, lock_used_at, created_at, closed_at'

export async function resolveTab(browserId: string, instanceId: string, tabId: unknown): Promise<TabRow> {
  if (typeof tabId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tabId))
    throw new TabError('tab_not_found', 'tabId must be the exact tabId returned by browser_list_tabs or browser_open_tab.')
  const { rows: [row] } = await pool.query(`SELECT ${tabColumns} FROM browser_tabs WHERE id=$1 AND browser_id=$2`, [tabId, browserId])
  if (!row || row.closed_at) throw new TabError('tab_not_found', `Browser tab ${tabId} is no longer open. List tabs again.`)
  if (row.instance_id !== instanceId) throw new TabError('tab_not_found', `Browser tab ${tabId} belongs to an earlier browser session (Chrome restarted). List tabs again.`)
  return row
}

/**
 * Lock the tab to the calling session. Refused while another active session
 * holds the lock (or, before anyone used it, owns the tab). With lock: false
 * (read-only tokens) only that check is made and the tab stays as it is.
 */
export async function claimTab(browserId: string, tabId: string, sessionKey: string, { lock = true }: { lock?: boolean } = {}): Promise<TabRow> {
  return transaction(async client => {
    const { rows: [tab] } = await client.query(`SELECT ${tabColumns} FROM browser_tabs WHERE id=$1 AND browser_id=$2 AND closed_at IS NULL FOR UPDATE`, [tabId, browserId])
    if (!tab) throw new TabError('tab_not_found', `Browser tab ${tabId} is no longer open. List tabs again.`)
    const holder = tab.lock_session ?? tab.owner_session
    if (holder && holder !== sessionKey && await activeSession(client, browserId, holder))
      throw new TabError('browser_tab_owned_by_another_session', 'This tab is in use by another active agent session. Open a new tab or wait until that session ends.')
    if (!lock) return tab as TabRow
    const { rows: [updated] } = await client.query(`UPDATE browser_tabs SET lock_session=$2, lock_used_at=now() WHERE id=$1 RETURNING ${tabColumns}`, [tabId, sessionKey])
    return updated as TabRow
  })
}

/** Unknown opaque runtime tabs are registered as user tabs in this browser generation. */
export async function publicTabIds(browserId: string, instanceId: string, runtimeTabIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(runtimeTabIds.filter(id => /^[A-Za-z0-9_-]{1,128}$/.test(id)))]
  const map = new Map<string, string>()
  if (!ids.length) return map
  const { rows } = await pool.query(`SELECT id, runtime_tab_id FROM browser_tabs WHERE browser_id=$1 AND instance_id=$2 AND closed_at IS NULL AND runtime_tab_id = ANY($3::text[])`, [browserId, instanceId, ids])
  for (const row of rows) map.set(row.runtime_tab_id, row.id)
  for (const id of ids) {
    if (map.has(id)) continue
    const { rows: [row] } = await pool.query(
      `INSERT INTO browser_tabs(browser_id,instance_id,runtime_tab_id) VALUES ($1,$2,$3)
       ON CONFLICT (browser_id,instance_id,runtime_tab_id) WHERE closed_at IS NULL DO UPDATE SET runtime_tab_id=EXCLUDED.runtime_tab_id RETURNING id`,
      [browserId, instanceId, id])
    map.set(id, row.id)
  }
  return map
}

export async function registerCreatedTab(browserId: string, instanceId: string, runtimeTabId: string, sessionKey: string, retention: 'temporary' | 'retained'): Promise<string> {
  const { rows: [row] } = await pool.query(
    `INSERT INTO browser_tabs(browser_id,instance_id,runtime_tab_id,owner_session,retention,lock_session,lock_used_at) VALUES ($1,$2,$3,$4,$5,$4,now())
     ON CONFLICT (browser_id,instance_id,runtime_tab_id) WHERE closed_at IS NULL
     DO UPDATE SET owner_session=EXCLUDED.owner_session, retention=EXCLUDED.retention, lock_session=EXCLUDED.lock_session, lock_used_at=now()
     RETURNING id`,
    [browserId, instanceId, runtimeTabId, sessionKey, retention])
  return row.id
}

export async function markTabClosed(browserId: string, instanceId: string, runtimeTabId: string): Promise<void> {
  await pool.query(`UPDATE browser_tabs SET closed_at=now() WHERE browser_id=$1 AND instance_id=$2 AND runtime_tab_id=$3 AND closed_at IS NULL`, [browserId, instanceId, runtimeTabId])
}
/** A new Chrome session invalidates every Chrome tab id of earlier instances. */
export async function retireOtherInstances(browserId: string, instanceId: string): Promise<void> {
  await pool.query(`UPDATE browser_tabs SET closed_at=now() WHERE browser_id=$1 AND instance_id<>$2 AND closed_at IS NULL`, [browserId, instanceId])
}
export async function setTabViewport(tabId: string, viewport: Viewport | null): Promise<void> {
  await pool.query(`UPDATE browser_tabs SET viewport=$2 WHERE id=$1`, [tabId, viewport ? JSON.stringify(viewport) : null])
}

export type TabView = {
  retention: Retention
  owner: 'this_session' | 'another_session' | 'user'
  lockedBy: 'this_session' | 'another_session' | null
  viewport: Viewport | null
  usage: { relation: 'current' | 'unrelated'; usedAt: string; ageMs: number } | null
}
/** Ownership and usage relative to the caller; never reveals other sessions' handles. */
export async function describeTabs(browserId: string, tabIds: string[], sessionKey: string): Promise<Map<string, TabView>> {
  const views = new Map<string, TabView>()
  if (!tabIds.length) return views
  const { rows } = await pool.query(`SELECT ${tabColumns} FROM browser_tabs WHERE browser_id=$1 AND id = ANY($2::uuid[])`, [browserId, tabIds])
  const { rows: active } = await pool.query(
    `SELECT session_key FROM mcp_sessions WHERE browser_id=$1 AND ended_at IS NULL AND last_seen_at > now() - ($2::bigint * interval '1 millisecond')`, [browserId, SESSION_IDLE_MS])
  const activeKeys = new Set(active.map(row => row.session_key as string))
  for (const row of rows as TabRow[]) {
    const holder = row.lock_session
    views.set(row.id, {
      retention: row.retention,
      owner: row.owner_session === null || row.retention === 'user' ? 'user' : row.owner_session === sessionKey ? 'this_session' : 'another_session',
      lockedBy: holder && activeKeys.has(holder) ? (holder === sessionKey ? 'this_session' : 'another_session') : null,
      viewport: row.viewport,
      usage: holder && row.lock_used_at ? { relation: holder === sessionKey ? 'current' : 'unrelated', usedAt: row.lock_used_at.toISOString(), ageMs: Math.max(0, Date.now() - row.lock_used_at.getTime()) } : null,
    })
  }
  return views
}

export type LifecycleDecision =
  | { kind: 'result'; result: Record<string, unknown> }
  | { kind: 'close'; tab: TabRow }
  | { kind: 'handoff'; tab: TabRow; resetViewport: boolean }
/** r5d tab_lifecycle rules: only this session's agent-created, non-user tabs can change. */
export async function tabLifecycle(browserId: string, tab: TabRow, sessionKey: string, mode: string, preserveViewport: boolean): Promise<LifecycleDecision> {
  if (tab.owner_session !== sessionKey || tab.retention === 'user') return { kind: 'result', result: { changed: false, code: 'not_session_created_tab' } }
  if (mode === 'cleanup') {
    if (tab.retention !== 'temporary') return { kind: 'result', result: { closed: false, code: 'retained_tab' } }
    return { kind: 'close', tab }
  }
  if (mode === 'handoff') {
    return { kind: 'handoff', tab, resetViewport: !preserveViewport && tab.viewport !== null }
  }
  const retention = mode === 'temporary' ? 'temporary' : 'retained'
  await pool.query(`UPDATE browser_tabs SET retention=$3 WHERE id=$1 AND browser_id=$2`, [tab.id, browserId, retention])
  return { kind: 'result', result: { changed: true, retention, owner: 'this_session' } }
}

/** End a session: release its locks; its temporary tabs become eligible for the cleanup sweep. */
export async function endSession(browserId: string, sessionKey: string, reason: 'session_end' | 'idle'): Promise<{ releasedLocks: number }> {
  await pool.query(`UPDATE mcp_sessions SET ended_at=now(), end_reason=$3 WHERE browser_id=$1 AND session_key=$2 AND ended_at IS NULL`, [browserId, sessionKey, reason])
  const released = await pool.query(`UPDATE browser_tabs SET lock_session=NULL WHERE browser_id=$1 AND lock_session=$2 AND closed_at IS NULL`, [browserId, sessionKey])
  return { releasedLocks: released.rowCount ?? 0 }
}

/** Idle sessions (bounded batch) are ended; returns the browsers affected. */
export async function expireIdleSessions(limit = 200): Promise<{ browserId: string; tokenId: string; sessionKey: string }[]> {
  const { rows } = await pool.query(
    `UPDATE mcp_sessions SET ended_at=now(), end_reason='idle' WHERE ctid IN (
       SELECT ctid FROM mcp_sessions WHERE ended_at IS NULL AND last_seen_at < now() - ($1::bigint * interval '1 millisecond') LIMIT $2)
     RETURNING browser_id, session_key, token_id`, [SESSION_IDLE_MS, limit])
  for (const row of rows) await pool.query(`UPDATE browser_tabs SET lock_session=NULL WHERE browser_id=$1 AND lock_session=$2 AND closed_at IS NULL`, [row.browser_id, row.session_key])
  return rows.map(row => ({ browserId: row.browser_id, tokenId: row.token_id, sessionKey: row.session_key }))
}

/**
 * Temporary tabs whose owner session is no longer active and that no other
 * active session is using. Only for the currently connected instance.
 */
export async function cleanupCandidates(browserId: string, instanceId: string, onlySession?: string): Promise<TabRow[]> {
  const { rows } = await pool.query(
    `SELECT ${tabColumns.split(', ').map(c => `t.${c}`).join(', ')} FROM browser_tabs t
     WHERE t.browser_id=$1 AND t.instance_id=$2 AND t.closed_at IS NULL AND t.retention='temporary' AND t.owner_session IS NOT NULL
       AND ($4::text IS NULL OR t.owner_session=$4)
       AND NOT EXISTS (SELECT 1 FROM mcp_sessions s WHERE s.browser_id=t.browser_id AND s.session_key=t.owner_session AND s.ended_at IS NULL
                       AND s.last_seen_at > now() - ($3::bigint * interval '1 millisecond'))
       AND (t.lock_session IS NULL OR t.lock_session=t.owner_session OR NOT EXISTS (
             SELECT 1 FROM mcp_sessions s WHERE s.browser_id=t.browser_id AND s.session_key=t.lock_session AND s.ended_at IS NULL
             AND s.last_seen_at > now() - ($3::bigint * interval '1 millisecond')))
     LIMIT 50`, [browserId, instanceId, SESSION_IDLE_MS, onlySession ?? null])
  return rows
}

/** Bounded retention of closed/retired tab rows and ended sessions. */
export async function cleanupTabRows(limit = 1000): Promise<void> {
  await pool.query(`DELETE FROM browser_tabs WHERE ctid IN (SELECT ctid FROM browser_tabs WHERE closed_at < now() - interval '7 days' LIMIT $1)`, [limit])
  await pool.query(`DELETE FROM mcp_sessions WHERE ctid IN (SELECT ctid FROM mcp_sessions WHERE last_seen_at < now() - interval '30 days' LIMIT $1)`, [limit])
}
