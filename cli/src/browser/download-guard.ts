import fs from 'node:fs/promises'
import path from 'node:path'
import type { BrowserContext, CDPSession } from 'playwright-core'

/** Chrome's final state for one download, as reported to the guard's browser-level session. */
export type DownloadSettlement = { state: 'completed' | 'canceled'; filePath?: string }
/** A completed private-spool download that no Playwright page download event surfaced. */
export type UnattributedDownload = { guid: string; url: string; suggestedFilename: string }
/** The parts of a Playwright Download used to match it to Chrome's download GUID. */
export type ObservedDownload = { url(): string; suggestedFilename(): string }

type Entry = {
  guid: string
  key: string
  url: string
  suggestedFilename: string
  state: 'inProgress' | 'completed' | 'canceled'
  received: number
  filePath?: string
  settled: Promise<DownloadSettlement>
  settle(settlement: DownloadSettlement): void
  deadline?: ReturnType<typeof setTimeout>
  grace?: ReturnType<typeof setTimeout>
  prune?: ReturnType<typeof setTimeout>
  /** Playwright download tentatively matched by URL and suggested filename. */
  observer?: ObservedDownload
  /** A capture confirmed this exact GUID through Download.path(). */
  claimed: boolean
  adopted: boolean
  /** Adoption postponements while a same-key page download may still claim this GUID. */
  deferrals: number
}

const ACTIVE_LIMIT = 8
const AGGREGATE_LIMIT = 512 * 1024 * 1024
/** How long Chrome may take to finish one admitted download before it is cancelled. */
export const DOWNLOAD_DEADLINE_MS = 10 * 60 * 1000
const ADOPTION_GRACE_MS = 5_000
/** Bounds how long adoption waits for a same-key page download to claim (about 30 s). */
const MAX_ADOPTION_DEFERRALS = 6
const OBSERVATION_TTL_MS = 30_000
const SETTLED_RETENTION_MS = 10 * 60 * 1000
const PARTIAL_CLEANUP_DELAY_MS = 1_000
const MAX_ENTRIES = 512

const key = (url: string, suggestedFilename: string) => `${url}\n${suggestedFilename}`
const timer = (handle: ReturnType<typeof setTimeout>) => { handle.unref?.(); return handle }

/**
 * Owns Chrome's download routing for the dedicated default context.
 *
 * Chrome keeps one download-behavior override per browser context and lets the
 * most recent `Browser.setDownloadBehavior` caller own it: when that caller's CDP
 * session detaches, Chrome falls back to its normal download folder and real
 * filenames. A page-target session detaches when its tab closes, so the guard
 * uses a browser-level session that lives as long as the connection and is never
 * detached while the browser runs. The same session receives download events for
 * every tab, which the admission limits and capture verification rely on.
 */
export class DownloadGuard {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, { observer: ObservedDownload; at: number }[]>()
  private readonly guids = new WeakMap<ObservedDownload, string>()
  private readonly earlyClaims = new Map<string, number>()
  private readonly listeners = new Set<(download: UnattributedDownload) => boolean>()
  private stopped = false
  private reasserting?: Promise<void>

  constructor(private readonly cdp: CDPSession, readonly directory: string, private readonly limit: number) {}

  /** The exact private-spool leaf Chrome writes for a GUID under allowAndName. */
  leaf(guid: string) { return path.join(this.directory, guid) }
  isSpoolPath(filePath: string, guid: string) { return path.resolve(filePath) === path.resolve(this.directory, guid) }

  async start() {
    this.cdp.on('Browser.downloadWillBegin', event => this.began(event))
    this.cdp.on('Browser.downloadProgress', event => this.progressed(event))
    await this.route()
  }

  private route() {
    return this.cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.directory, eventsEnabled: true })
  }

  /** Re-pin routing if Chrome reports a completed download outside the spool. */
  private reassert() {
    this.reasserting ??= this.route().then(() => {}, () => {}).finally(() => { this.reasserting = undefined })
  }

  private activeEntries() { return [...this.entries.values()].filter(entry => entry.state === 'inProgress') }

  private began({ guid, url, suggestedFilename }: { guid: string; url: string; suggestedFilename: string }) {
    if (this.stopped) { void this.cancel(guid); return }
    let settle!: (settlement: DownloadSettlement) => void
    const settled = new Promise<DownloadSettlement>(resolve => { settle = resolve })
    const entry: Entry = { guid, key: key(url, suggestedFilename), url, suggestedFilename, state: 'inProgress', received: 0, settled, settle, claimed: this.earlyClaims.delete(guid), adopted: false, deferrals: 0 }
    this.entries.set(guid, entry)
    this.bound()
    if (this.activeEntries().length > ACTIVE_LIMIT) void this.cancel(guid)
    else entry.deadline = timer(setTimeout(() => void this.cancel(guid), DOWNLOAD_DEADLINE_MS))
    const queue = this.pending.get(entry.key)
    while (queue?.length) {
      const next = queue.shift()!
      if (Date.now() - next.at <= OBSERVATION_TTL_MS && !this.guids.has(next.observer)) { this.match(entry, next.observer); break }
    }
    if (queue && !queue.length) this.pending.delete(entry.key)
  }

  private progressed({ guid, totalBytes, receivedBytes, state, filePath }: { guid: string; totalBytes: number; receivedBytes: number; state: string; filePath?: string }) {
    const entry = this.entries.get(guid)
    if (!entry) {
      // Every download in the owned context begins after installation, so an
      // unknown active GUID was not admitted by this guard.
      if (state === 'inProgress' && !this.stopped) void this.cancel(guid)
      return
    }
    if (entry.state !== 'inProgress') return
    entry.received = receivedBytes
    if (state === 'inProgress') {
      const aggregate = this.activeEntries().reduce((total, item) => total + item.received, 0)
      if (receivedBytes > this.limit || totalBytes > this.limit || aggregate > AGGREGATE_LIMIT) void this.cancel(guid)
      return
    }
    clearTimeout(entry.deadline)
    entry.state = state === 'completed' ? 'completed' : 'canceled'
    entry.filePath = typeof filePath === 'string' && filePath ? filePath : undefined
    entry.settle({ state: entry.state, filePath: entry.filePath })
    if (entry.state === 'canceled') {
      // Interrupted downloads keep Chrome's partial file for resumption. Remove
      // only this GUID's exact leaves; nothing else in the spool is touched.
      timer(setTimeout(() => void this.removeLeaves(guid).catch(() => {}), PARTIAL_CLEANUP_DELAY_MS))
    } else if (entry.filePath && !this.isSpoolPath(entry.filePath, guid)) {
      this.reassert()
    } else {
      this.considerAdoption(entry)
    }
    entry.prune = timer(setTimeout(() => this.forget(entry), SETTLED_RETENTION_MS))
  }

  private considerAdoption(entry: Entry) {
    clearTimeout(entry.grace)
    if (this.stopped || entry.observer || entry.claimed || entry.adopted || entry.state !== 'completed') return
    if (entry.filePath && !this.isSpoolPath(entry.filePath, entry.guid)) return
    entry.grace = timer(setTimeout(() => {
      if (this.stopped || entry.observer || entry.claimed || entry.adopted) return
      // Before the data plugin listens (startup), keep the file and look again.
      if (!this.listeners.size) { this.considerAdoption(entry); return }
      // A page download with the same URL and filename may still confirm this
      // GUID as its own; wait for it, within a bound.
      if (this.awaitingClaim(entry) && entry.deferrals++ < MAX_ADOPTION_DEFERRALS) { this.considerAdoption(entry); return }
      entry.adopted = true
      const offered = { guid: entry.guid, url: entry.url, suggestedFilename: entry.suggestedFilename }
      let accepted = false
      for (const listener of this.listeners) accepted = listener(offered) || accepted
      // Nobody can admit it now (the runtime is disconnected): drop the bytes,
      // like any other download that cannot be admitted.
      if (!accepted) void this.removeLeaves(entry.guid).catch(() => {})
    }, ADOPTION_GRACE_MS))
  }

  /** Whether a page download with the same URL and filename may still claim this entry's GUID. */
  private awaitingClaim(entry: Entry) {
    const now = Date.now()
    if ((this.pending.get(entry.key) ?? []).some(item => now - item.at <= OBSERVATION_TTL_MS)) return true
    for (const other of this.entries.values())
      if (other !== entry && other.key === entry.key && other.observer && !other.claimed) return true
    return false
  }

  private match(entry: Entry, observer: ObservedDownload) {
    entry.observer = observer
    this.guids.set(observer, entry.guid)
    clearTimeout(entry.grace)
  }

  /**
   * A Playwright page download event surfaced this download. Matches the oldest
   * unmatched download with the same URL and suggested filename; the exact GUID is
   * confirmed later through claim(). Unmatched completed downloads are adopted.
   */
  observe(observer: ObservedDownload) {
    if (this.stopped || this.guids.has(observer)) return
    const k = key(observer.url(), observer.suggestedFilename())
    const entry = [...this.entries.values()].find(item => item.key === k && !item.observer && !item.claimed && !item.adopted)
    if (entry) { this.match(entry, observer); return }
    const now = Date.now()
    const queue = (this.pending.get(k) ?? []).filter(item => now - item.at <= OBSERVATION_TTL_MS)
    queue.push({ observer, at: now })
    this.pending.set(k, queue.slice(-32))
  }

  /** Confirms the exact GUID a capture owns. False if the download was already adopted. */
  claim(guid: string, observer?: ObservedDownload): boolean {
    const entry = this.entries.get(guid)
    if (!entry) {
      const now = Date.now()
      for (const [claimed, at] of this.earlyClaims) if (now - at > OBSERVATION_TTL_MS) this.earlyClaims.delete(claimed)
      this.earlyClaims.set(guid, now)
      if (observer) this.guids.set(observer, guid)
      return true
    }
    if (entry.adopted) return false
    entry.claimed = true
    clearTimeout(entry.grace)
    if (observer && entry.observer !== observer) {
      // Same URL and filename matched crosswise: move each tentative match to its
      // exact GUID so the other download stays attributed or becomes adoptable.
      const displaced = entry.observer
      const previous = this.guids.get(observer)
      const other = previous && previous !== guid ? this.entries.get(previous) : undefined
      entry.observer = observer
      this.guids.set(observer, guid)
      if (other && other.observer === observer && !other.claimed) {
        other.observer = displaced
        if (displaced) this.guids.set(displaced, other.guid)
        else this.considerAdoption(other)
      } else if (displaced) this.guids.delete(displaced)
    }
    return true
  }

  /**
   * A page download failed or was refused before confirming its GUID: undo its
   * tentative match, so a download it was matched to by mistake becomes adoptable.
   */
  release(observer: ObservedDownload) {
    for (const [k, queue] of this.pending) {
      const rest = queue.filter(item => item.observer !== observer)
      if (rest.length === queue.length) continue
      if (rest.length) this.pending.set(k, rest)
      else this.pending.delete(k)
    }
    const guid = this.guids.get(observer)
    const entry = guid ? this.entries.get(guid) : undefined
    if (!entry || entry.observer !== observer || entry.claimed) return
    entry.observer = undefined
    this.guids.delete(observer)
    this.considerAdoption(entry)
  }

  settlement(guid: string) { return this.entries.get(guid)?.settled }

  /**
   * Receives completed spool downloads that no page download surfaced. Return
   * false when the download cannot be admitted; its file is then removed.
   */
  onUnattributed(listener: (download: UnattributedDownload) => boolean) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async cancel(guid: string) { await this.cdp.send('Browser.cancelDownload', { guid }).catch(() => {}) }

  /** Unlinks this GUID's exact completed and partial leaves, never another path. */
  async removeLeaves(guid: string) {
    for (const leaf of [this.leaf(guid), `${this.leaf(guid)}.crdownload`])
      await fs.unlink(leaf).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
  }

  private forget(entry: Entry) {
    if (entry.state === 'inProgress' || this.entries.get(entry.guid) !== entry) return
    clearTimeout(entry.grace)
    this.entries.delete(entry.guid)
  }

  private bound() {
    for (const entry of this.entries.values()) {
      if (this.entries.size <= MAX_ENTRIES) break
      if (entry.state !== 'inProgress') { clearTimeout(entry.prune); this.forget(entry) }
    }
  }

  /**
   * Stops admission and cancels active downloads before the owned browser closes.
   * The session stays attached on purpose: detaching it would hand routing back to
   * Chrome's normal download folder for whatever the browser does before exit.
   */
  async stop() {
    if (this.stopped) return
    this.stopped = true
    this.listeners.clear()
    this.pending.clear()
    const active: string[] = []
    for (const entry of this.entries.values()) {
      clearTimeout(entry.deadline); clearTimeout(entry.grace); clearTimeout(entry.prune)
      if (entry.state === 'inProgress') active.push(entry.guid)
    }
    await Promise.all(active.map(guid => this.cancel(guid)))
  }
}

/**
 * Pins Chrome's downloads in the owned default context to the private spool. The
 * caller must pass the very directory given to connectOverCDP({ artifactsDir }), so
 * Playwright's Download.path() and Chrome's writer agree. Fails closed if the spool
 * is not a private owned directory or routing cannot be installed.
 */
export async function installDownloadGuard(context: BrowserContext, directory: string, limit = 256 * 1024 * 1024): Promise<DownloadGuard> {
  const resolved = path.resolve(directory)
  const stat = await fs.lstat(resolved)
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(resolved) !== resolved ||
      (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())))
    throw new Error('Download spool must be a private directory owned by the current user')
  const browser = context.browser()
  if (!browser) throw new Error('Download guard requires an owned browser connection')
  const cdp = await browser.newBrowserCDPSession()
  const guard = new DownloadGuard(cdp, resolved, limit)
  try {
    await guard.start()
    return guard
  } catch (error) {
    await cdp.detach().catch(() => {})
    throw error
  }
}
