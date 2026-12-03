/**
 * Isolated browser sessions (!758, after r5d-browser's !440). The CLI runs one Chrome per named
 * browser session, each with its own profile, so an agent can be signed in to the same site as
 * several accounts at once. The default session is the profile's own Chrome, as before sessions;
 * a session made with create_session starts empty and lasts until an agent ends it.
 *
 * Each running session's Chrome is an owned Chrome like the default one (lifecycle.ts): its own
 * user-data-dir, runtime.lock, run directory, download guard and private spool, launched with the
 * same checks. NativeRuntime follows its context, so every tool works on its tabs; tab IDs are
 * random UUIDs, so a tab ID names its session.
 *
 * State under the installation root, per CLI profile (never under profiles/<name>, whose path
 * the process scan of assertProfileStopped matches as a substring):
 *   sessions/<profile>/sessions.json   the browser sessions: ID, name, color, creation, last use
 *   sessions/<profile>/<id>/           a session's Chrome profile, with its runtime.lock and
 *                                      run-<instance>/ while its Chrome runs
 * An ephemeral profile's sessions live in sessions/ephemeral-<uuid>/ and are deleted when it stops.
 *
 * A session's Chrome starts in the background when a tab is first opened in it (no startup
 * window, its first page in a minimized window), stops after BROWSER_SESSION_IDLE_STOP_MS
 * without tabs, and starts again, still signed in, when a tab is next opened in it. It closes
 * with the CLI, like the default Chrome. Ending a session closes its Chrome and only then deletes
 * its directory. Tab IDs are per runtime instance, so ended sessions' tab IDs are remembered for
 * this run only: an action on one is refused as browser_session_ended.
 */
import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BrowserContext } from 'playwright-core'
import { launchDedicated, privateDirectory } from './lifecycle'
import { assertProfileStopped } from './recovery'
import { RuntimeFault } from '../runtime/failures'
import { outsideCancellation } from '../runtime/cancellation'
import type { NativeRuntime } from '../runtime/native'
import type { BrowserSessionsAccess } from '../runtime/plugins'
import {
  BROWSER_SESSION_IDLE_STOP_MS, DEFAULT_BROWSER_SESSION, MAX_BROWSER_SESSIONS, browserSessionNameProblem, isBrowserSessionId,
  type BrowserSessionLabel, type BrowserSessionOperation,
} from '../../../shared/browser-sessions'

export const REGISTRY_FILE = 'sessions.json'
/** How often idle Chromes are looked for. */
const IDLE_CHECK_INTERVAL_MS = 30_000
/** Last-used times are written at most this often, and with every change of the sessions. */
const USAGE_WRITE_INTERVAL_MS = 30_000
/** Ended sessions remembered this run, so that actions on their tabs are refused as ended. */
const ENDED_SESSIONS_KEPT = 20
const MAX_REGISTRY_BYTES = 1_000_000
/** Window colors that tell sessions' Chromes apart, as #rrggbb. The default session keeps Chrome's theme. */
const SESSION_COLORS = ['#9334e6', '#188038', '#e37400', '#e52592', '#007b83', '#d93025', '#795548', '#1a73e8']
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
const ISO = (value: unknown) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))

type SessionEntry = { id: string; name: string; color: string; createdAt: string; lastUsedAt?: string }
type Registry = { version: 1; defaultSession: { lastUsedAt?: string }; sessions: SessionEntry[] }
type Launch = Awaited<ReturnType<typeof launchDedicated>>
type Running = { entry: SessionEntry; launch: Launch; context: BrowserContext; emptySince?: number; busy: number; closing: boolean }
type Ended = { id: string; name: string; endedAt: string; tabIds: Set<string> }

/** A session as agents see it. `createdAt` is null for the default. No agent session identifiers. */
export type BrowserSessionView = {
  id: string; name: string; default?: true; color?: string
  running: boolean; tabCount: number
  createdAt: string | null; lastUsedAt: string | null
}

export type BrowserSessionsOptions = {
  /** The installation root (~/.browser-mcp). */
  root: string
  /** The CLI profile these sessions belong to, for messages and recovery. */
  profile: string
  /** This profile's sessions directory: <root>/sessions/<profile directory name>. */
  directory: string
  /** Delete the sessions when the CLI stops (--ephemeral). */
  ephemeral: boolean
  chromePath?: string
  runtime: NativeRuntime
  /** Aborted when the CLI begins to stop: a start in progress is cancelled. */
  signal: AbortSignal
  /** A line for the terminal. */
  log: (line: string) => void
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code

function parseRegistry(value: unknown): Registry {
  const fail = (): never => { throw new Error('it does not hold browser sessions') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
  const record = value as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.sessions) || record.sessions.length > MAX_BROWSER_SESSIONS) fail()
  const defaults = record.defaultSession ?? {}
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) fail()
  const defaultUse = (defaults as Record<string, unknown>).lastUsedAt
  if (defaultUse !== undefined && !ISO(defaultUse)) fail()
  const sessions = (record.sessions as unknown[]).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fail()
    const { id, name, color, createdAt, lastUsedAt, ...rest } = item as Record<string, unknown>
    if (Object.keys(rest).length || !isBrowserSessionId(id) || typeof name !== 'string' || !NAME.test(name) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/.test(color) || !ISO(createdAt) || (lastUsedAt !== undefined && !ISO(lastUsedAt))) return fail()
    return { id, name, color, createdAt: createdAt as string, ...(lastUsedAt ? { lastUsedAt: lastUsedAt as string } : {}) }
  })
  const ids = new Set(sessions.map(session => session.id)), names = new Set(sessions.map(session => session.name.toLowerCase()))
  if (ids.size !== sessions.length || names.size !== sessions.length) fail()
  return { version: 1, defaultSession: defaultUse ? { lastUsedAt: defaultUse as string } : {}, sessions }
}

/** The registry, or an empty one when there is none. Refuses a file that is not a private regular file. */
async function readRegistry(file: string): Promise<Registry> {
  let handle: fs.FileHandle
  try {
    // O_NONBLOCK: a FIFO in place of the file must not stall startup; it fails the type check.
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (errno(error) === 'ENOENT') return { version: 1, defaultSession: {}, sessions: [] }
    throw new Error(`cannot open it (${errno(error) ?? 'unknown'})`)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REGISTRY_BYTES || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error('it is not a private regular file owned by you')
    let value: unknown
    try { value = JSON.parse(await handle.readFile('utf8')) } catch { throw new Error('it is not valid JSON') }
    return parseRegistry(value)
  } finally { await handle.close().catch(() => {}) }
}

/** Replace the registry atomically with a private file. */
async function writeRegistry(directory: string, registry: Registry) {
  const temporary = path.join(directory, `.${REGISTRY_FILE}.${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(registry))
    await handle.sync()
    await handle.close()
    await fs.rename(temporary, path.join(directory, REGISTRY_FILE))
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  const parent = await fs.open(directory, 'r').catch(() => undefined)
  await parent?.sync().catch(() => {})
  await parent?.close().catch(() => {})
}

/**
 * A new session's Chrome profile, labelled before Chrome first starts: the profile's name, and a
 * window color that tells this session's windows apart from the others'.
 */
async function seedProfile(profile: string, entry: SessionEntry) {
  await fs.mkdir(path.join(profile, 'Default'), { mode: 0o700 })
  // Chrome keeps the color as an ARGB SkColor, a signed 32-bit integer in JSON.
  const color = (0xff000000 | Number.parseInt(entry.color.slice(1), 16)) | 0
  const seed = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  await seed(path.join(profile, 'Default', 'Preferences'), { browser: { theme: { user_color: color, color_variant: 1 } }, profile: { name: entry.name } })
  await seed(path.join(profile, 'Local State'), { profile: { info_cache: { Default: { name: entry.name, is_using_default_name: false } } } })
}

/** The browser sessions of one CLI profile: its default Chrome, and the sessions' Chromes, started on demand. */
export class BrowserSessions implements BrowserSessionsAccess {
  private readonly running = new Map<string, Running>()
  /** Sessions whose Chrome is starting. */
  private readonly starting = new Map<string, Promise<Running>>()
  /** Sessions whose Chrome is stopping: idle, ended, quit by itself or the CLI stopping. */
  private readonly stopping = new Map<string, Promise<string[]>>()
  private readonly ended: Ended[] = []
  private writing: Promise<void> = Promise.resolve()
  private usageWrittenAt = 0
  private usageChanged = false
  private closed = false
  private readonly idleTimer: ReturnType<typeof setInterval>

  private constructor(private readonly options: BrowserSessionsOptions, private registry: Registry) {
    this.idleTimer = setInterval(() => { void this.stopIdle().catch(() => {}) }, IDLE_CHECK_INTERVAL_MS)
    this.idleTimer.unref?.()
  }

  /** Read (or create) the profile's sessions directory. Throws when its registry cannot be trusted. */
  static async open(options: BrowserSessionsOptions): Promise<BrowserSessions> {
    const directory = await privateDirectory(options.directory)
    if (directory !== options.directory || !directory.startsWith(`${path.resolve(options.root)}${path.sep}`)) throw new Error('The sessions directory must be inside the installation root')
    let registry: Registry
    try { registry = await readRegistry(path.join(directory, REGISTRY_FILE)) }
    catch (error) { throw new Error(`Cannot read the browser sessions ${JSON.stringify(path.join(directory, REGISTRY_FILE))} (${message(error)}). Keep it and the session directories beside it intact.`) }
    return new BrowserSessions(options, registry)
  }

  private label(id: string): BrowserSessionLabel {
    if (id === DEFAULT_BROWSER_SESSION) return { id, name: DEFAULT_BROWSER_SESSION }
    return { id, name: this.registry.sessions.find(session => session.id === id)?.name ?? id }
  }

  private sessionDirectory(id: string): string {
    if (!isBrowserSessionId(id)) throw new Error('Not a browser session ID')
    return path.join(this.options.directory, id)
  }

  private save(): Promise<void> {
    const snapshot: Registry = structuredClone(this.registry)
    const write = this.writing.then(() => writeRegistry(this.options.directory, snapshot))
    this.writing = write.catch(() => {})
    this.usageWrittenAt = Date.now()
    this.usageChanged = false
    return write
  }

  /** Write last-used times that changed. Informational: a failed write is carried by the next. */
  private async flush() {
    if (this.usageChanged) await this.save().catch(() => { this.usageChanged = true })
  }

  private used(id: string) {
    const target = id === DEFAULT_BROWSER_SESSION ? this.registry.defaultSession : this.registry.sessions.find(session => session.id === id)
    if (!target) return
    target.lastUsedAt = new Date().toISOString()
    this.usageChanged = true
    if (Date.now() - this.usageWrittenAt >= USAGE_WRITE_INTERVAL_MS) void this.flush()
  }

  private view(id: string): BrowserSessionView {
    const engine = this.options.runtime.engine
    if (id === DEFAULT_BROWSER_SESSION) return {
      id, name: DEFAULT_BROWSER_SESSION, default: true, running: true, tabCount: engine.tabsIn(this.options.runtime.context).length,
      createdAt: null, lastUsedAt: this.registry.defaultSession.lastUsedAt ?? null,
    }
    const entry = this.registry.sessions.find(session => session.id === id)!
    const chrome = this.running.get(id)
    const running = !!chrome && !chrome.closing
    return {
      id, name: entry.name, color: entry.color, running, tabCount: running ? engine.tabsIn(chrome.context).length : 0,
      createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt ?? null,
    }
  }

  /** Every session, the default first. */
  list(): BrowserSessionView[] {
    return [this.view(DEFAULT_BROWSER_SESSION), ...this.registry.sessions.map(session => this.view(session.id))]
  }

  /** For the local status command: names, running state and tab counts only. */
  summary() {
    return this.list().map(({ name, running, tabCount }) => ({ name, running, tabCount }))
  }

  /** A session by its name (without regard to case) or ID; refusals change nothing. */
  private resolve(reference: unknown): { id: string; name: string; entry?: SessionEntry } {
    const wanted = String(reference ?? DEFAULT_BROWSER_SESSION)
    if (wanted.toLowerCase() === DEFAULT_BROWSER_SESSION) return { id: DEFAULT_BROWSER_SESSION, name: DEFAULT_BROWSER_SESSION }
    const entry = this.registry.sessions.find(session => session.id === wanted) ?? this.registry.sessions.find(session => session.name.toLowerCase() === wanted.toLowerCase())
    if (entry) return { id: entry.id, name: entry.name, entry }
    const ended = this.ended.find(session => session.id === wanted || session.name.toLowerCase() === wanted.toLowerCase())
    if (ended) throw new RuntimeFault('browser_session_ended',
      `Browser session "${ended.name}" was ended at ${ended.endedAt}: its Chrome was closed and its sign-ins and site data deleted. Create a new browser session with browser_create_session, or use one that browser_list_sessions lists.`,
      true, { browserSession: { id: ended.id, name: ended.name } })
    throw new RuntimeFault('browser_session_not_found',
      `This browser has no browser session named ${JSON.stringify(wanted.slice(0, 40))} or with that ID. browser_list_sessions lists its browser sessions; browser_create_session creates one.`, true)
  }

  assertTabAvailable(tabId: string): void {
    const ended = this.ended.find(session => session.tabIds.has(tabId))
    if (ended) throw new RuntimeFault('browser_session_ended',
      `This tab was in browser session "${ended.name}", which was ended at ${ended.endedAt}: its Chrome was closed and its sign-ins and site data deleted, so the tab is gone. Use browser_list_tabs to choose an open tab.`,
      true, { browserSession: { id: ended.id, name: ended.name } })
  }

  noteTabUse(tabId: string): void {
    const session = this.options.runtime.engine.browserSessionOf(tabId)
    if (!session) return
    this.used(session.id)
    const running = this.running.get(session.id)
    if (running) running.emptySince = undefined
  }

  async execute(op: BrowserSessionOperation, args: Record<string, unknown>): Promise<unknown> {
    if (op === 'list_sessions') return { sessions: this.list() }
    if (op === 'create_session') return this.create(args.name)
    return this.end(args.session)
  }

  private async create(name: unknown) {
    const problem = browserSessionNameProblem(name)
    if (problem) throw new RuntimeFault('browser_session_name_invalid', problem, true)
    const wanted = name as string
    const taken = this.registry.sessions.find(session => session.name.toLowerCase() === wanted.toLowerCase())
    if (taken) throw new RuntimeFault('browser_session_exists',
      `This browser already has a browser session named "${taken.name}". Open tabs in it with browser_open_tab's session, or choose another name.`,
      true, { browserSession: this.view(taken.id) })
    if (this.registry.sessions.length >= MAX_BROWSER_SESSIONS) throw new RuntimeFault('browser_session_limit',
      `This browser already holds ${MAX_BROWSER_SESSIONS} browser sessions besides the default, its limit. End one that is no longer needed with browser_end_session (browser_list_sessions lists them), then create this one.`, true)
    if (this.closed) throw new RuntimeFault('browser_sessions_unavailable', 'The Browser MCP runtime is stopping. Nothing was created.', true)
    const colors = new Set(this.registry.sessions.map(session => session.color))
    const entry: SessionEntry = {
      id: randomUUID(), name: wanted,
      color: SESSION_COLORS.find(color => !colors.has(color)) ?? SESSION_COLORS[this.registry.sessions.length % SESSION_COLORS.length]!,
      createdAt: new Date().toISOString(),
    }
    const directory = this.sessionDirectory(entry.id)
    try {
      await fs.mkdir(directory, { mode: 0o700 })
      await seedProfile(directory, entry)
      this.registry.sessions.push(entry)
      await this.save()
    } catch (error) {
      this.registry.sessions = this.registry.sessions.filter(session => session.id !== entry.id)
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      this.options.log(`Browser session "${entry.name}" could not be created (${errno(error) ?? 'write failed'}).`)
      throw new RuntimeFault('browser_sessions_unavailable', 'The browser session could not be saved on the browser host, so nothing was created. Its terminal says why.', true)
    }
    this.options.log(`Browser session "${entry.name}" created; its Chrome starts in the background when a tab is opened in it.`)
    return { created: true, browserSession: this.view(entry.id) }
  }

  async contextFor(reference: unknown): Promise<{ context: BrowserContext; browserSession: BrowserSessionLabel; done(): void }> {
    const session = this.resolve(reference)
    if (!session.entry) {
      this.used(DEFAULT_BROWSER_SESSION)
      return { context: this.options.runtime.context, browserSession: this.label(DEFAULT_BROWSER_SESSION), done: () => {} }
    }
    const running = await this.ensureRunning(session.entry)
    running.busy++
    running.emptySince = undefined
    this.used(running.entry.id)
    let done = false
    return {
      context: running.context, browserSession: this.label(running.entry.id),
      done: () => { if (done) return; done = true; running.busy--; running.emptySince = undefined },
    }
  }

  /** The session's Chrome, started first when it is not running. */
  private async ensureRunning(entry: SessionEntry): Promise<Running> {
    // A Chrome that is stopping (idle, or quit by itself) finishes stopping first.
    await this.stopping.get(entry.id)?.catch(() => undefined)
    const running = this.running.get(entry.id)
    if (running && !running.closing) return running
    let starting = this.starting.get(entry.id)
    if (!starting) {
      // Outside the requesting operation's cancellation: a start that outlives that operation
      // still completes, and later operations use it.
      starting = outsideCancellation(() => this.start(entry)).finally(() => this.starting.delete(entry.id))
      this.starting.set(entry.id, starting)
    }
    return await starting
  }

  private async start(entry: SessionEntry): Promise<Running> {
    const failed = (reason: string, details?: unknown) => {
      if (details !== undefined && !this.options.signal.aborted) this.options.log(`Browser session "${entry.name}": its Chrome did not start: ${message(details)}`)
      return new RuntimeFault('browser_session_start_failed', reason, true, { browserSession: { id: entry.id, name: entry.name } })
    }
    if (this.closed || this.options.signal.aborted) throw failed('The Browser MCP runtime is stopping, so the browser session was not started. Nothing was opened.')
    let launch: Launch
    try {
      launch = await launchDedicated({
        root: this.options.root, profile: this.options.profile, chromePath: this.options.chromePath, signal: this.options.signal,
        browserSession: { directory: this.sessionDirectory(entry.id), label: entry.name },
      })
    } catch (error) {
      throw failed(`Its Chrome did not start; the terminal that runs browser-mcp says why (after a crash, for example, a stale lock that browser-mcp browser recover removes once the old browser-mcp and its Chrome processes have stopped). Nothing was opened. Other browser sessions and the default session keep working.`, error)
    }
    if (this.closed || this.options.signal.aborted || !this.registry.sessions.some(session => session.id === entry.id)) {
      await launch.close().catch(() => {})
      throw failed('The browser session was ended, or the runtime began to stop, while its Chrome started. Nothing was opened.')
    }
    const running: Running = { entry, launch, context: launch.context, busy: 0, closing: false }
    this.running.set(entry.id, running)
    try {
      this.options.runtime.attachContext(launch.context, {
        tabStatePath: path.join(launch.runPath, 'tabs.json'),
        browserSession: { id: entry.id, name: entry.name },
        background: true,
        startupPage: launch.startupPage,
        downloads: launch.downloads,
      })
    } catch (error) {
      await this.stop(running).catch(() => {})
      throw failed('Its Chrome started, but the runtime could not follow it, so it was closed again. Nothing was opened.', error)
    }
    // Its Chrome quit by itself (the user quit it, or it crashed): the session stays.
    void launch.lifecycle.ended.then(() => this.exited(running))
    if (launch.chromeOpenedTabs) this.options.log(`Browser session "${entry.name}": its Chrome opened ${launch.chromeOpenedTabs} tab(s) by itself at startup.`)
    this.options.log(`Browser session "${entry.name}": started its Chrome in the background.`)
    return running
  }

  /** Stops following a session's Chrome and closes it; returns its tab IDs. Throws when Chrome did not stop. */
  private stop(running: Running): Promise<string[]> {
    const id = running.entry.id
    const pending = this.stopping.get(id)
    if (pending) return pending
    running.closing = true
    if (this.running.get(id) === running) this.running.delete(id)
    const tabIds = this.options.runtime.detachContext(running.context)
    // Outside the requesting operation's cancellation, like a start: Chrome must finish closing.
    const stopping = outsideCancellation(() => running.launch.close()).then(() => tabIds).finally(() => {
      if (this.stopping.get(id) === stopping) this.stopping.delete(id)
    })
    this.stopping.set(id, stopping)
    return stopping
  }

  /** Its Chrome exited or disconnected without being stopped: release it; it starts again on its next tab. */
  private async exited(running: Running) {
    if (running.closing) return
    try { await this.stop(running) }
    catch (error) { this.options.log(`Browser session "${running.entry.name}": its Chrome ended, but its profile could not be released (${message(error)}).`) }
    if (this.closed || this.options.signal.aborted) return
    const report = await running.launch.lifecycle.report().catch(() => undefined)
    this.options.log(report?.failed
      ? `Browser session "${running.entry.name}": its Chrome stopped unexpectedly. ${report.summary} It starts again, still signed in, when a tab is opened in it.`
      : `Browser session "${running.entry.name}": its Chrome quit. It starts again, still signed in, when a tab is opened in it.`)
  }

  /** Stops each session's Chrome that has had no tabs for BROWSER_SESSION_IDLE_STOP_MS. */
  async stopIdle(now = Date.now()) {
    for (const running of [...this.running.values()]) {
      if (running.closing) continue
      if (running.busy || this.options.runtime.engine.tabsIn(running.context).length) { running.emptySince = undefined; continue }
      running.emptySince ??= now
      if (now - running.emptySince < BROWSER_SESSION_IDLE_STOP_MS) continue
      try {
        await this.stop(running)
        this.options.log(`Browser session "${running.entry.name}": stopped its Chrome after ${BROWSER_SESSION_IDLE_STOP_MS / 60_000} minutes without tabs. It starts again, still signed in, when a tab is opened in it.`)
      } catch (error) {
        this.options.log(`Browser session "${running.entry.name}": its Chrome did not stop when it was idle (${message(error)}).`)
      }
    }
  }

  /** Ends a session: closes its Chrome, then deletes its directory with its profile. Any agent may end any but the default. */
  private async end(reference: unknown) {
    const session = this.resolve(reference)
    if (!session.entry) throw new RuntimeFault('browser_session_default',
      'The default session is the browser\'s own profile and cannot be ended. Only browser sessions made with browser_create_session can.', true)
    const entry = session.entry
    const label = { id: entry.id, name: entry.name }
    const failed = (reason: string, details?: unknown) => {
      if (details !== undefined) this.options.log(`Browser session "${entry.name}" was not ended: ${message(details)}`)
      return new RuntimeFault('browser_session_end_failed', reason, false, { browserSession: label }, true)
    }
    // A start in progress finishes first, so that its Chrome closes too.
    await this.starting.get(entry.id)?.catch(() => undefined)
    let tabIds: string[] = []
    const running = this.running.get(entry.id)
    try { tabIds = running ? await this.stop(running) : await this.stopping.get(entry.id) ?? [] }
    catch (error) { throw failed('Its Chrome did not quit, so nothing was deleted. Ask the user to quit that Chrome, then end the browser session again.', error) }
    const directory = this.sessionDirectory(entry.id)
    // Only once no Chrome uses its profile, and only a session directory this CLI created.
    try {
      await assertProfileStopped(directory)
      const stat = await fs.lstat(directory).catch(error => { if (errno(error) === 'ENOENT') return undefined; throw error })
      if (stat) {
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new Error('not a browser session directory')
        await fs.rm(directory, { recursive: true, force: true })
      }
    } catch (error) {
      throw failed('Its profile could not be removed safely (a process may still use it). The browser session remains; ending it again is safe.', error)
    }
    this.registry.sessions = this.registry.sessions.filter(other => other.id !== entry.id)
    this.ended.unshift({ ...label, endedAt: new Date().toISOString(), tabIds: new Set(tabIds) })
    this.ended.splice(ENDED_SESSIONS_KEPT)
    await this.save().catch(error => this.options.log(`Browser session "${entry.name}" ended, but the list of browser sessions could not be saved (${errno(error) ?? 'write failed'}).`))
    this.options.log(`Browser session "${entry.name}" ended: its Chrome closed and its profile deleted.`)
    return { ended: true, browserSession: label, closedTabs: tabIds.length, profileDeleted: true }
  }

  /**
   * The CLI stops: every session's Chrome closes, like the default one. Sessions and their sign-ins
   * stay for the next start, except an ephemeral profile's, which are deleted. Throws when a
   * Chrome did not stop, after trying every one.
   */
  async close(): Promise<void> {
    this.closed = true
    clearInterval(this.idleTimer)
    await Promise.allSettled([...this.starting.values()])
    const results = await Promise.allSettled([...this.running.values()].map(running => this.stop(running)))
    await Promise.allSettled([...this.stopping.values()])
    await this.flush()
    await this.writing
    const errors = results.flatMap(result => result.status === 'rejected' ? [message(result.reason)] : [])
    if (this.options.ephemeral) {
      for (const entry of this.registry.sessions) {
        const directory = this.sessionDirectory(entry.id)
        try { await assertProfileStopped(directory); await fs.rm(directory, { recursive: true, force: true }) }
        catch (error) { errors.push(`browser session "${entry.name}" was kept: ${message(error)}`) }
      }
      if (!errors.length) {
        await fs.rm(path.join(this.options.directory, REGISTRY_FILE), { force: true }).catch(() => {})
        await fs.rmdir(this.options.directory).catch(() => {})
      }
    }
    if (errors.length) throw new Error(`Browser sessions: ${errors.join('; ')}`)
  }
}
