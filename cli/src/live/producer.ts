import WebSocket from 'ws'
import type { CDPSession, Page } from 'playwright-core'
import type { EventFrame, WatchFrame } from '../../../shared/protocol'
import { encodeFrame, eventMessage, headerFrom } from './wire'
import { isRuntimeTabId, MAX_LIVE_FRAME_BYTES } from '../../../backend/live-wire'

export type NativeLiveOptions = {
  mediaUrl: string; token: string; instanceId: string; credentialEpoch: number
  /** Resolve an existing runtime tab, in any browser session's Chrome; document origins do not determine capture support. */
  getPage(runtimeTabId: string): Page | undefined
  /** Check runtime page availability; false/rejection denies media. Chrome may separately refuse capture. */
  authorizePage(page: Page): Promise<boolean>
  sendEvent(event: EventFrame): void
}
const STAGE_TIMEOUT_MS = 5000
/** Capture attempts a navigation interrupted (a renderer swap, a pop-up loading) are retried this often, with growing delays. */
const MAX_ATTACH_RETRIES = 4
class CaptureTimeout extends Error {
  constructor(readonly stage: string) { super(`Capture stage timed out: ${stage}`) }
}
async function bounded<T>(stage: string, operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CaptureTimeout(stage)), STAGE_TIMEOUT_MS)
    })])
  } finally { clearTimeout(timer) }
}
/** Separate, bounded media transport. Consent is exclusively a local caller decision. */
export class NativeLiveProducer {
  private enabled = false
  private active = false
  private closed = false
  private tab?: string
  /** Takeover: the tab the user controls. The stream stays on it while set. */
  private controlTab?: string
  private generation = 0
  private serial: Promise<void> = Promise.resolve()
  private socket?: WebSocket
  private cdp?: CDPSession
  private heartbeat?: ReturnType<typeof setInterval>
  private unlisten?: () => void
  private frameSeq = 0
  private navSeq = 0
  private eventWindow = { start: 0, count: 0 }
  /** Interrupted capture attempts on `retryTab` so far (see `retry`). */
  private retries = 0
  private retryTab?: string
  constructor(private readonly options: NativeLiveOptions) {
    const url = new URL(options.mediaUrl)
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/ws/browser/media') throw new Error('Invalid media endpoint')
    if (!Number.isSafeInteger(options.credentialEpoch) || options.credentialEpoch < 1) throw new Error('Invalid media binding')
  }
  /** Local CLI only. Never called by watch/control input. */
  setEnabled(enabled: boolean): Promise<void> {
    if (this.closed) return this.serial
    this.enabled = enabled
    this.options.sendEvent({ type: 'event', event: 'live_settings', enabled })
    return this.schedule()
  }
  onWatch(frame: WatchFrame): Promise<void> {
    if (this.closed) return this.serial
    this.active = frame.active === true
    if (isRuntimeTabId(frame.followTabId) && (!this.controlTab || frame.followTabId === this.controlTab)) this.tab = frame.followTabId
    return this.schedule()
  }
  followTab(runtimeTabId: string): Promise<void> {
    if (this.closed || !isRuntimeTabId(runtimeTabId) || runtimeTabId === this.tab || (this.controlTab && runtimeTabId !== this.controlTab)) return this.serial
    this.tab = runtimeTabId; this.navSeq++
    return this.schedule()
  }
  /** Takeover started (a tab) or ended (undefined). While set, agent activity elsewhere never moves the stream. */
  setControl(runtimeTabId: string | undefined): Promise<void> {
    if (this.closed) return this.serial
    this.controlTab = isRuntimeTabId(runtimeTabId) ? runtimeTabId : undefined
    if (!this.controlTab || this.controlTab === this.tab) return this.serial
    this.tab = this.controlTab; this.navSeq++
    return this.schedule()
  }
  emitCursor(event: unknown): void {
    const ws = this.socket
    if (!this.enabled || !this.active || this.closed || !ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 512 * 1024) return
    if (!event || typeof event !== 'object' || (event as any).runtimeTabId !== this.tab) return
    try { if (!this.tab || !this.options.getPage(this.tab)) return } catch { return }
    const now = Date.now()
    if (now - this.eventWindow.start >= 1000) this.eventWindow = { start: now, count: 0 }
    if (++this.eventWindow.count > 60) return
    const message = eventMessage(event, this.navSeq)
    if (message) ws.send(message)
  }
  async stop(): Promise<void> {
    this.closed = true; this.enabled = false; this.active = false
    await this.schedule()
  }
  private state(state: 'disabled' | 'idle' | 'starting' | 'streaming' | 'blocked', detail?: string) {
    this.options.sendEvent({ type: 'event', event: 'live_state', state, ...(this.tab ? { runtimeTabId: this.tab } : {}), ...(detail ? { detail } : {}) } as EventFrame)
  }
  private schedule(): Promise<void> {
    const generation = ++this.generation
    // Invalidate callbacks synchronously; teardown and attach remain serialized.
    this.serial = this.serial.then(() => this.reconcile(generation)).catch(() => { this.state('blocked', 'capture_unavailable') })
    return this.serial
  }
  /**
   * A navigation interrupted attaching to the tab (a renderer swap, as when a pop-up
   * loads): try again shortly, a few times, before reporting capture as blocked.
   */
  private retry(generation: number, detail: string) {
    if (generation !== this.generation) return
    if (this.retryTab !== this.tab) { this.retryTab = this.tab; this.retries = 0 }
    if (this.retries >= MAX_ATTACH_RETRIES) { this.state('blocked', detail); return }
    const timer = setTimeout(() => { if (generation === this.generation) void this.schedule() }, 250 * ++this.retries)
    timer.unref?.()
  }
  private async teardown() {
    clearInterval(this.heartbeat); this.heartbeat = undefined
    this.unlisten?.(); this.unlisten = undefined
    const ws = this.socket; this.socket = undefined
    if (ws) ws.terminate()
    const cdp = this.cdp; this.cdp = undefined
    if (cdp) {
      // Detach must still run if Chrome never answers stopScreencast.
      await bounded('stop_screencast', cdp.send('Page.stopScreencast')).catch(() => {})
      await bounded('detach', cdp.detach()).catch(() => {})
    }
  }
  private async reconcile(generation: number) {
    await this.teardown()
    if (generation !== this.generation) return
    if (this.closed || !this.enabled) { this.state('disabled'); return }
    if (!this.active || !this.tab) { this.state('idle'); return }
    const tab = this.tab
    const page = this.options.getPage(tab)
    if (!page || page.isClosed()) { this.state('blocked', 'page_unavailable'); return }
    const invalidateDocument = () => { this.navSeq++ }
    page.on('framenavigated', invalidateDocument)
    this.unlisten = () => page.off('framenavigated', invalidateDocument)
    const initialNav = this.navSeq
    let authorized = false
    try { authorized = await bounded('authorize', this.options.authorizePage(page)) } catch (error) {
      await this.teardown()
      if (generation === this.generation) this.state('blocked', error instanceof CaptureTimeout ? `${error.stage}_timeout` : 'page_unavailable')
      return
    }
    if (generation !== this.generation) { await this.teardown(); return }
    if (initialNav !== this.navSeq) { await this.teardown(); this.retry(generation, 'page_unavailable'); return }
    if (!authorized) { await this.teardown(); this.state('blocked', 'page_unavailable'); return }
    this.state('starting')
    const ws = new WebSocket(this.options.mediaUrl, { maxPayload: 2048, perMessageDeflate: false })
    this.socket = ws
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { ws.terminate(); reject(new Error('Media timeout')) }, 5000)
        const done = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve() }
        ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.options.token, instanceId: this.options.instanceId, credentialEpoch: this.options.credentialEpoch })))
        ws.once('error', () => done(new Error('Media unavailable')))
        ws.once('close', () => done(new Error('Media closed')))
        ws.once('message', data => { try { if (JSON.parse(data.toString()).type === 'ready') done(); else done(new Error('Media rejected')) } catch { done(new Error('Media rejected')) } })
      })
      if (generation !== this.generation) { await this.teardown(); return }
      // Observe transport loss BEFORE awaiting CDP attach. Otherwise a close
      // during attach is lost and we report streaming on a dead media socket.
      // Only the server's close counts: teardown detaches the socket first.
      ws.on('error', () => {})
      ws.once('close', () => { if (generation === this.generation && !this.closed && this.socket === ws) { this.active = false; void this.schedule() } })
      if (ws.readyState !== WebSocket.OPEN) { this.active = false; await this.teardown(); this.state('idle'); return }
      let abandoned = false
      const attaching = page.context().newCDPSession(page).then(session => {
        // A timed-out attach can resolve later; never orphan its session.
        if (abandoned) void bounded('detach', session.detach()).catch(() => {})
        return session
      })
      let cdp: CDPSession
      try { cdp = await bounded('attach', attaching) } catch (error) { abandoned = true; throw error }
      this.cdp = cdp
      if (generation !== this.generation) { await this.teardown(); return }
      let checkingFrame = false
      // At most 10 frames a second, throttled per stream: a newly attached tab's first frame never waits on
      // the previous tab's. A frame that arrives too soon is kept (the newest only) and sent once the window
      // passes, so a page that stops repainting, such as a sign-in pop-up, still shows its latest state.
      let lastFrame = 0
      let deferred: ReturnType<typeof setTimeout> | undefined
      type Frame = { data: string; metadata: Parameters<typeof headerFrom>[3] }
      const forward = (event: Frame, nav: number) => {
        if (generation !== this.generation || nav !== this.navSeq || !this.enabled || !this.active || ws.readyState !== WebSocket.OPEN) return
        const wait = Math.max(lastFrame + 100 - Date.now(), checkingFrame || ws.bufferedAmount > 512 * 1024 ? 100 : 0)
        if (wait > 0) {
          clearTimeout(deferred)
          deferred = setTimeout(() => { deferred = undefined; forward(event, nav) }, wait)
          deferred.unref?.()
          return
        }
        lastFrame = Date.now()
        checkingFrame = true
        void (async () => {
          try {
            const allowed = await bounded('frame_authorize', this.options.authorizePage(page))
            if (generation !== this.generation || nav !== this.navSeq || this.closed || !this.enabled || !this.active || this.socket !== ws || ws.readyState !== WebSocket.OPEN) return
            if (!allowed || this.options.getPage(tab) !== page) { this.active = false; void this.schedule(); return }
            if (ws.bufferedAmount <= 512 * 1024) ws.send(encodeFrame(headerFrom(tab, nav, ++this.frameSeq, event.metadata), event.data))
          } catch { /* Authorization or encoding failure: never forward or log page data. */ }
          finally { checkingFrame = false }
        })()
      }
      cdp.on('Page.screencastFrame', event => {
        // ACK even dropped frames: Chrome must not queue indefinitely.
        void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
        if (generation !== this.generation || !this.enabled || !this.active || ws.readyState !== WebSocket.OPEN) return
        let allowed = false
        try { allowed = this.options.getPage(tab) === page } catch { /* policy denies */ }
        if (!allowed) { this.active = false; void this.schedule(); return }
        if (event.data.length > Math.ceil(MAX_LIVE_FRAME_BYTES / 3) * 4) return
        // The document it shows is the current one now; a navigation before it is sent drops it.
        forward(event, this.navSeq)
      })
      const startNav = this.navSeq
      const stillAllowed = await bounded('authorize', this.options.authorizePage(page))
      if (generation !== this.generation) { await this.teardown(); return }
      if (startNav !== this.navSeq) { await this.teardown(); this.retry(generation, 'capture_unavailable'); return }
      if (!stillAllowed) { await this.teardown(); this.state('blocked', 'page_unavailable'); return }
      await bounded('start_screencast', cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 }))
      if (generation !== this.generation) { await this.teardown(); return }
      this.heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024) ws.send('{"type":"ping"}') }, 20_000)
      this.heartbeat.unref?.()
      this.retries = 0
      this.state('streaming')
    } catch (error) {
      await this.teardown()
      if (generation !== this.generation) return
      const detail = error instanceof CaptureTimeout ? `${error.stage}_timeout` : 'capture_unavailable'
      // Attaching often fails while the tab moves to another renderer (a pop-up loading): try again a few times.
      if (!page.isClosed()) this.retry(generation, detail)
      else this.state('blocked', detail)
    }
  }
}
