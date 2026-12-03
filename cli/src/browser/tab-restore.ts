import fs, { type FileHandle } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Browser, CDPSession, Page } from 'playwright-core'

/**
 * The tabs a named profile reopens when it starts again.
 *
 * The CLI follows the owned browser's page targets over its own browser-level CDP
 * session and saves their URLs in the profile directory, next to runtime.lock. At the
 * next start the runtime reopens them as user tabs once its guards are in place
 * (download routing, the service-worker block, the passkey guard), like open_tab does.
 * Chrome's own session restore would load them during startup, before the CLI connects,
 * and it adds the CLI's startup tab again at every restart.
 *
 * Only the profile's own (default) browser context is followed: Incognito and Guest
 * windows, and other profiles of the user-data-dir, are never saved.
 *
 * Stopping must not erase the list. Ctrl-C reaches Chrome as well, and closing the last
 * window, SIGINT and Browser.close all destroy every tab some 40 ms before the connection
 * drops. A closed tab is therefore forgotten only CLOSE_GRACE_MS after the last close, and
 * not while no tab would be left open, and recording freezes as soon as shutdown begins.
 * Only URLs are saved: no titles, history, cookies or page contents.
 */
export const OPEN_TABS_FILE = 'open-tabs.json'
/** At most this many tabs are saved and reopened: the ones opened first. */
export const MAX_SAVED_TABS = 100
/** A longer URL (for example state packed into a fragment) is not saved. */
export const MAX_SAVED_URL_LENGTH = 8192
/** A larger file is not read, and writes stay below it (JSON escaping can double a URL). */
const MAX_FILE_BYTES = 2 * 1024 * 1024
const CLOSE_GRACE_MS = 2_000
const WRITE_DELAY_MS = 500
/** How long saving waits for reopened tabs to report their URLs (they do once their navigation starts). */
const REPORT_TIMEOUT_MS = 5_000

const unref = (timer: ReturnType<typeof setTimeout>) => { timer.unref?.(); return timer }
const errno = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'operation-failed'
}
const tabCount = (count: number) => `${count} tab${count === 1 ? '' : 's'}`

/** The URL to save for a tab, or undefined for a tab that is not reopened. */
export function restorableUrl(value: string): string | undefined {
  if (value.length > MAX_SAVED_URL_LENGTH) return undefined
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  // Web pages and local files only: blank, internal (chrome:, devtools:), data: and blob:
  // pages are not reopened. A URL with inline credentials is never written to disk.
  if (!['http:', 'https:', 'file:'].includes(url.protocol) || url.username || url.password) return undefined
  return value
}

export type SavedTabs = { urls: string[]; problem?: 'unsafe' | 'invalid' | 'unreadable' }

/** The saved URLs, first-opened tab first. No file means no tabs; an unusable file is reported, never trusted. */
export async function readSavedTabs(profileDir: string): Promise<SavedTabs> {
  let handle: FileHandle
  try {
    // O_NONBLOCK: a FIFO in place of the file must not stall startup; it fails the type check.
    handle = await fs.open(path.join(profileDir, OPEN_TABS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = errno(error)
    return code === 'ENOENT' ? { urls: [] } : { urls: [], problem: code === 'ELOOP' ? 'unsafe' : 'unreadable' }
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES ||
        (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) return { urls: [], problem: 'unsafe' }
    const value = JSON.parse(await handle.readFile('utf8')) as { version?: unknown; tabs?: unknown } | null
    if (!value || typeof value !== 'object' || value.version !== 1 || !Array.isArray(value.tabs)) return { urls: [], problem: 'invalid' }
    const urls = value.tabs.flatMap((tab: unknown) => {
      const url = tab && typeof tab === 'object' && typeof (tab as { url?: unknown }).url === 'string' ? restorableUrl((tab as { url: string }).url) : undefined
      return url ? [url] : []
    })
    return { urls: urls.slice(0, MAX_SAVED_TABS) }
  } catch {
    return { urls: [], problem: 'invalid' }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** The saved-list JSON, leaving out trailing tabs that would make it too large to read back. */
function serialize(urls: readonly string[]): string {
  const tabs: { url: string }[] = []
  let bytes = Buffer.byteLength(JSON.stringify({ version: 1, tabs }))
  for (const url of urls) {
    const size = Buffer.byteLength(JSON.stringify({ url })) + 1
    if (bytes + size > MAX_FILE_BYTES) break
    tabs.push({ url })
    bytes += size
  }
  return JSON.stringify({ version: 1, tabs })
}

/** Replace the saved list atomically with a private file. */
async function writeSavedTabs(profileDir: string, urls: readonly string[]) {
  const temporary = path.join(profileDir, `.${OPEN_TABS_FILE}.${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(serialize(urls))
    await handle.sync()
    await handle.close()
    await fs.rename(temporary, path.join(profileDir, OPEN_TABS_FILE))
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  // Best effort: make the rename itself durable.
  const directory = await fs.open(profileDir, 'r').catch(() => undefined)
  await directory?.sync().catch(() => {})
  await directory?.close().catch(() => {})
}

/** Saved URLs that are not open yet, in saved order: a tab Chrome reopened itself is not opened twice. */
export function tabsToReopen(saved: readonly string[], open: readonly string[]): string[] {
  const remaining = new Map<string, number>()
  for (const url of open) remaining.set(url, (remaining.get(url) ?? 0) + 1)
  return saved.filter(url => {
    const count = remaining.get(url) ?? 0
    if (count) remaining.set(url, count - 1)
    return !count
  })
}

/** The browser context of a page, from its target. */
async function contextOf(page: Page | undefined): Promise<string | undefined> {
  if (!page || page.isClosed()) return undefined
  const cdp = await page.context().newCDPSession(page).catch(() => undefined)
  try { return (await cdp?.send('Target.getTargetInfo'))?.targetInfo.browserContextId }
  catch { return undefined }
  finally { await cdp?.detach().catch(() => {}) }
}

type TargetInfo = { targetId: string; type: string; url: string; subtype?: string; browserContextId?: string }
type Tab = { url: string; closed: boolean }

/** Follows one owned browser's tabs and saves them in its named profile's directory. */
export class OpenTabsRecorder {
  /** Page targets in the order they were first seen, the order tabs reopen in. */
  private readonly tabs = new Map<string, Tab>()
  private cdp?: CDPSession
  /** The profile's own browser context. Unknown only if Chrome reports none; then every page counts. */
  private browserContextId?: string
  private frozen = false
  private saving = false
  private dirty = false
  private closeTimer?: ReturnType<typeof setTimeout>
  private writeTimer?: ReturnType<typeof setTimeout>
  private writing: Promise<void> = Promise.resolve()
  private warned = false

  constructor(readonly profileDir: string, private readonly profile: string) {}

  async start(browser: Browser, startupPage?: Page) {
    const cdp = await browser.newBrowserCDPSession()
    this.cdp = cdp
    // Before discovery reports any target: other contexts (Incognito, Guest) are never followed.
    this.browserContextId = (await cdp.send('Target.getBrowserContexts')).defaultBrowserContextId ?? await contextOf(startupPage)
    // The visible URL of each tab, as in its address bar: the failed URL on an error page
    // and a pending browser-initiated navigation too, where the page reports neither.
    cdp.on('Target.targetCreated', ({ targetInfo }) => this.seen(targetInfo))
    cdp.on('Target.targetInfoChanged', ({ targetInfo }) => this.seen(targetInfo))
    cdp.on('Target.targetDestroyed', ({ targetId }) => this.destroyed(targetId))
    browser.once('disconnected', () => this.freeze())
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    for (const info of (await cdp.send('Target.getTargets')).targetInfos) this.seen(info)
  }

  /**
   * Open a blank background tab in the profile's own context over the browser-level
   * session, and return its target ID: attaching to an existing tab could wait for its
   * modal dialog (see BrowserRuntime.reopenTab).
   */
  async createBlankTab(): Promise<string> {
    if (!this.cdp) throw new Error('Tab recording has not started')
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank', background: true, ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}) })
    return targetId
  }

  /** Restorable URLs of the open tabs. */
  openUrls(): string[] {
    return [...this.tabs.values()].flatMap(tab => {
      const url = tab.closed ? undefined : restorableUrl(tab.url)
      return url ? [url] : []
    })
  }

  /** Wait, bounded, until at least `count` open tabs have a restorable URL. */
  async reported(count: number) {
    const deadline = Date.now() + REPORT_TIMEOUT_MS
    while (!this.frozen && this.openUrls().length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  }

  private seen(info: TargetInfo) {
    // Tabs and popups of this profile; prerendered pages (subtype prerender) are not tabs yet.
    if (this.frozen || info.type !== 'page' || info.subtype) return
    if (this.browserContextId && info.browserContextId !== this.browserContextId) return
    const tab = this.tabs.get(info.targetId)
    if (tab?.url === info.url) return
    if (tab) tab.url = info.url
    else {
      this.tabs.set(info.targetId, { url: info.url, closed: false })
      // A new tab means the browser is not stopping: forget the tabs closed before it.
      this.forgetClosed()
    }
    this.changed()
  }

  private destroyed(targetId: string) {
    const tab = this.tabs.get(targetId)
    if (this.frozen || !tab || tab.closed) return
    tab.closed = true
    clearTimeout(this.closeTimer)
    this.closeTimer = unref(setTimeout(() => this.forgetClosed(), CLOSE_GRACE_MS))
  }

  /**
   * Forget closed tabs while another tab is open. Closing the last window stops Chrome on
   * Linux, while macOS keeps it running without windows: with no tab open, the closed
   * tabs are kept until the browser stops (they are saved) or opens a tab again.
   */
  private forgetClosed() {
    const all = [...this.tabs.values()]
    if (this.frozen || !all.some(tab => tab.closed) || !all.some(tab => !tab.closed)) return
    clearTimeout(this.closeTimer)
    for (const [targetId, tab] of this.tabs) if (tab.closed) this.tabs.delete(targetId)
    this.changed()
  }

  private changed() {
    this.dirty = true
    if (this.saving && !this.frozen) this.writeTimer ??= unref(setTimeout(() => { this.writeTimer = undefined; void this.flush() }, WRITE_DELAY_MS))
  }

  /** Write the list if it changed. Never rejects: a failed write is reported once and retried at the next change. */
  private flush(): Promise<void> {
    this.writing = this.writing.then(async () => {
      if (!this.saving || !this.dirty) return
      this.dirty = false
      try {
        // Tabs closed within the grace period are still listed, so a stop keeps them.
        const urls = [...this.tabs.values()].flatMap(tab => { const url = restorableUrl(tab.url); return url ? [url] : [] }).slice(0, MAX_SAVED_TABS)
        await writeSavedTabs(this.profileDir, urls)
      } catch (error) {
        this.dirty = true
        if (!this.warned) {
          this.warned = true
          console.error(`Could not save the open tabs of profile ${this.profile} (${errno(error)}); they may not reopen at the next start.`)
        }
      }
    }).catch(() => {})
    return this.writing
  }

  /** Start saving the open tabs. Only once reopening finished or was skipped: an earlier write would drop saved tabs. */
  async startSaving() {
    if (this.frozen) return
    this.saving = true
    this.dirty = true
    await this.flush()
  }

  /** Stop following tabs as soon as the browser begins to stop: the tabs it closes from now on stay saved. */
  freeze() {
    if (this.frozen) return
    this.frozen = true
    clearTimeout(this.closeTimer)
    clearTimeout(this.writeTimer)
    this.writeTimer = undefined
  }

  /**
   * Freeze and save the tabs that were open when the browser began to stop. Never throws.
   * The CDP session is left to end with the browser, which is closing whenever this runs.
   */
  async stop() {
    this.freeze()
    await this.flush()
  }
}

/** The BrowserRuntime method that reopens one tab (see BrowserRuntime.reopenTab). */
export type TabOpener = { reopenTab(url: string, reuse?: Page, createTarget?: () => Promise<string>): Promise<void> }

/**
 * Follow a named profile's tabs and, unless `reopen` is false, reopen the tabs it saved
 * when it last stopped. Returns lines for the terminal, or undefined. Only an abort
 * throws: tabs are a convenience and never keep the browser from starting.
 */
export async function restoreTabs(recorder: OpenTabsRecorder, options: {
  browser: Browser; opener: TabOpener; profile: string; reopen: boolean; signal: AbortSignal
  /** Chrome's untouched startup tab, reused for the first reopened tab. */
  startupPage?: Page
  /** Tabs Chrome opened itself during startup, before Browser MCP connected. */
  chromeOpenedTabs?: number
}): Promise<string | undefined> {
  const { profile, signal } = options
  const saved = await readSavedTabs(recorder.profileDir)
  signal.throwIfAborted()
  try { await recorder.start(options.browser, options.startupPage) } catch {
    signal.throwIfAborted()
    return `Could not follow the tabs of profile ${profile}: they are not saved this time${options.reopen && saved.urls.length ? ', and the saved tabs were not reopened' : ''}.`
  }
  signal.throwIfAborted()
  // Chrome starts with only the blank startup tab unless it opened pages itself: its own
  // "Continue where you left off" or pinned tabs. Those load before Browser MCP connects,
  // without its download routing, service-worker block or passkey guard.
  const chromeOpened = options.chromeOpenedTabs ?? 0
  const notes = chromeOpened ? [`Chrome opened ${tabCount(chromeOpened)} of profile ${profile} itself at startup, before Browser MCP's page protections were in place (its own "On startup" setting or pinned tabs). In this profile, keep "On startup" at "Open the New Tab page" and unpin tabs: Browser MCP reopens the saved tabs itself.`] : []
  const result = (line?: string) => [...(line ? [line] : []), ...notes].join('\n') || undefined
  if (!options.reopen || !saved.urls.length) {
    await recorder.startSaving()
    if (!options.reopen) return result(saved.urls.length ? `Not reopening the ${tabCount(saved.urls.length)} saved by profile ${profile} (--no-restore-tabs). The tabs open when this browser stops are saved instead.` : undefined)
    return result(saved.problem ? `The saved tabs of profile ${profile} could not be read (${saved.problem}); starting without them.` : undefined)
  }
  const open = recorder.openUrls(), urls = tabsToReopen(saved.urls, open)
  let reopened = 0, failed = 0
  for (const url of urls) {
    signal.throwIfAborted()
    try {
      await options.opener.reopenTab(url, reopened === 0 ? options.startupPage : undefined, () => recorder.createBlankTab())
      reopened++
    } catch {
      signal.throwIfAborted()
      failed++
    }
  }
  // Keep the saved list for the next start rather than lose it when nothing could be opened.
  if (failed && !reopened) return result(`Could not reopen the ${tabCount(failed)} saved by profile ${profile}. They are kept for the next start, and the tabs opened now are not saved.`)
  // Replace the saved list once every reopened tab is listed with its URL; a stop before
  // that keeps the old list. The browser connects to the server meanwhile.
  void recorder.reported(open.length + reopened).then(() => recorder.startSaving()).catch(() => {})
  const already = saved.urls.length - urls.length
  if (!reopened) return result(`The ${tabCount(already)} saved by profile ${profile} ${already === 1 ? 'was' : 'were'} already open.`)
  return result(`Reopened ${tabCount(reopened)} from the last session of profile ${profile}${already ? ` (${already} already open)` : ''}${failed ? `; ${failed} could not be opened` : ''}. Start with --no-restore-tabs for a blank window.`)
}
