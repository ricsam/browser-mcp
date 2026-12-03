import type { Page } from 'playwright-core'
import type { EventFrame, LiveDialog, TakeoverViewport } from '../../../shared/protocol'
import { isLiveRelease, isRuntimeTabId, LIVE_MODIFIERS, MAX_CONTROL_TABS, MAX_LIVE_DIALOG_MESSAGE, MAX_LIVE_DIALOG_TEXT, sanitizeLiveInput, type LiveInputEvent, type LiveMouseButton } from '../../../backend/live-wire'
import type { BrowserPageEvents, PageDialog } from '../browser/browser-events'
import { buttonBits, DRAG_HANDOVER_MS, DragInterception, FrameTarget } from '../browser/frame-input'

export type TakeoverOptions = {
  getPage(runtimeTabId: string): Page | undefined
  /** The runtime tab id of a page (a new page gets one). */
  idFor(page: Page): Promise<string>
  events(page: Page): BrowserPageEvents | undefined
  /**
   * Resolves once an agent input action already running in this tab settles (bounded
   * by its deadline); undefined when none runs. The user's input waits for it.
   */
  agentActivity(runtimeTabId: string): Promise<void> | undefined
  /** The tabs the user controls changed, or the one input goes to (and the stream shows). */
  onTabs(tabs: readonly string[], current: string): void
  /** Runtime -> server events on the control socket (dropped while disconnected). */
  sendEvent(event: EventFrame): void
  /** The browser host uses Command as its primary shortcut modifier (macOS). */
  hostMac: boolean
  /**
   * Fit (live-fit.v1): lay this tab out at `viewport` for the user's viewer, over the agent's own
   * viewport, or give it its own size back (null): the agent's viewport, or its window's.
   */
  setViewport?(runtimeTabId: string, viewport: TakeoverViewport | null): Promise<void>
}
/** The user's input state in one tab of the takeover. */
type Session = {
  tabId: string
  page: Page
  /** Keys pressed through Playwright, by the viewer's physical code (or key), with the key name used. */
  keys: Map<string, string>
  buttons: Set<LiveMouseButton>
  pointer: { x: number; y: number }
  ended: boolean
  cleanup: (() => void)[]
  /** An agent action that was already running in this tab: input waits until it settles. */
  gate?: Promise<void>
  /** When the user last brought this tab forward on the browser's computer (`show`). */
  shownAt: number
  /** Pointer input that goes to a cross-site frame's own target (see `routedMouse`). */
  route?: Route
}
/**
 * The cross-site frame of a restored document under the user's pointer, whose own target takes
 * pointer input at its coordinates (frame-input.ts, !834), and a press that began there.
 */
type Route = {
  target: FrameTarget
  /** Where the frame's viewport starts in the page's. */
  offset: { x: number; y: number }
  /** Buttons pressed in the frame: until they are released, the pointer's input goes there. */
  buttons: Set<LiveMouseButton>
  /** The HTML drag that a press there may start, handed to the runtime instead of Chrome's own drag loop. */
  drag?: DragInterception
  /** Whether that drag entered the frame's document yet (`dragEnter` sent). */
  entered?: boolean
  /** Whether the pointer moved while a button was held: an HTML drag may have started. */
  moved?: boolean
}
/** One takeover: the tab handed over, the pages it opened meanwhile, and the one input goes to. */
type Group = {
  /** The tab handed over: its identity for the server and the agent's tools. */
  root: string
  /** The root first, then pages the takeover's tabs opened (sign-in pop-ups), in order. */
  tabs: string[]
  session?: Session
  ended: boolean
  /** Close and pop-up listeners of every tab of the takeover. */
  cleanup: (() => void)[]
  /** Fit: the size the takeover's tabs are laid out at, as the server's latest control frame says. */
  viewport?: TakeoverViewport
  /** Tabs of the takeover laid out at that size: each gets its own size back when Fit or the takeover ends. */
  fitted: Set<string>
}
type Queued = { session: Session; event: LiveInputEvent | { kind: 'release_all' }; done?: () => void }
/** Queued input events; pointer moves coalesce, so this only fills when Chrome stalls or an agent action finishes first. */
const MAX_QUEUE = 128
/** One input step (a Playwright mouse or keyboard call) waits at most this long. */
const STEP_TIMEOUT_MS = 3_000
/** `show` raises the browser's window on its computer: at most once a second per tab. */
const SHOW_INTERVAL_MS = 1_000
const DIALOG_TYPES = new Set<LiveDialog['type']>(['alert', 'confirm', 'prompt', 'beforeunload', 'passkey', 'http_auth'])
const MODIFIERS = Object.entries(LIVE_MODIFIERS) as [keyof typeof LIVE_MODIFIERS, number][]
async function bounded(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

/**
 * Takeover input (live-control.v1). Replays the user's validated live-view input in
 * the tab they control, in order, through Playwright's mouse and keyboard: those
 * intercept HTML drag and drop (a synthetic drag would otherwise start Chrome's
 * platform drag loop) and send macOS editing commands. Pages the controlled tab opens
 * (a sign-in pop-up) join the takeover; input and the stream follow the newest and
 * return when it closes. Input is never logged, and nothing outlives the takeover:
 * leaving a tab releases every key and button the user still held there, before the
 * agent's next command on that tab (see `settled`). The user also has the browser's
 * own back, forward and reload (`navigate` input) and can bring the tab forward in its
 * window (`show`), and sees the tab's JavaScript dialogs, passkey prompts and HTTP sign-ins,
 * which Chrome draws outside the page: they answer a dialog, can cancel a passkey prompt
 * (completing one needs the browser's computer), and sign in to a site or cancel (!799).
 * With Fit (live-fit.v1) the takeover's tabs are laid out at a viewer's size, and get
 * their own size back when Fit or the takeover ends, before the agent's next command
 * there (see `settled`).
 */
export class TakeoverInput {
  private group?: Group
  private queue: Queued[] = []
  private pumping?: Promise<void>
  /** Per tab: the release of the user's latest input session there, until it has run. */
  private releases = new Map<string, Promise<void>>()
  /** Per tab: the latest Fit layout change there (or its undoing), until it has run. */
  private layouts = new Map<string, Promise<void>>()
  constructor(private readonly options: TakeoverOptions) {}

  /** The tab input goes to now. */
  get currentTab(): string | undefined { return this.group?.session?.tabId }

  /** The user controls this tab now (and pages it opens): report its dialogs and accept input for it; lay it out at `viewport` (Fit). */
  activate(root: string, viewport?: TakeoverViewport): void {
    if (!isRuntimeTabId(root) || this.group?.root === root) return
    this.deactivate()
    const page = this.options.getPage(root)
    if (!page || page.isClosed()) { this.lost(root); return }
    const group: Group = { root, tabs: [root], ended: false, cleanup: [], fitted: new Set(), ...(viewport ? { viewport: { ...viewport } } : {}) }
    this.group = group
    this.join(group, root, page)
    this.focus(group, root, page)
    if (group.viewport) this.layout(group, root)
  }

  /** Control returned to the agent: drop queued input and release what the user still holds; tabs laid out for Fit get their own size back. */
  deactivate(): void {
    const group = this.group
    if (group) this.end(group)
  }

  /** Fit (live-fit.v1): the size the takeover's tabs are laid out at now, as the server says, or none (their own size). */
  fit(viewport: TakeoverViewport | undefined): void {
    const group = this.group
    if (!group || group.ended || (viewport?.width === group.viewport?.width && viewport?.height === group.viewport?.height)) return
    group.viewport = viewport && { ...viewport }
    for (const tabId of viewport ? group.tabs : [...group.fitted]) this.layout(group, tabId)
  }

  /** One `input` frame from the server for the current tab of the takeover. Anything else is dropped. */
  input(frame: { runtimeTabId?: unknown; event?: unknown }): void {
    const session = this.group?.session
    if (!session || frame.runtimeTabId !== session.tabId) return
    const event = sanitizeLiveInput(frame.event)
    if (!event) return
    // A dialog answer never waits in the queue: the step in flight is usually the click the dialog
    // blocks, or the agent's action that opened it (which the busy gate waits for).
    if (event.kind === 'dialog') { void this.answerDialog(this.options.events(session.page), event).catch(() => {}); return }
    const last = this.queue[this.queue.length - 1]
    // Coalesce pointer moves: only the newest position matters.
    if (event.kind === 'mouse' && event.type === 'move' && last?.session === session && last.event.kind === 'mouse' && last.event.type === 'move') { last.event = event; return }
    const essential = isLiveRelease(event)
    if (this.queue.length >= (essential ? MAX_QUEUE * 2 : MAX_QUEUE)) return
    this.push({ session, event })
  }

  /**
   * Resolves once the release of the user's latest input session in `tabId` has run, and
   * the tab has its own size back after Fit (a few seconds at most), so the agent's next
   * command there never interleaves with them.
   */
  async settled(tabId: string): Promise<void> {
    const release = this.releases.get(tabId), layout = this.layouts.get(tabId)
    await Promise.all([release && bounded(release, STEP_TIMEOUT_MS), layout && bounded(layout, STEP_TIMEOUT_MS)])
  }

  /** Runtime disconnect or shutdown: release and forget everything, and give tabs their own size back (waiting a few seconds at most). */
  async stop(): Promise<void> {
    this.deactivate()
    const pumping = this.pumping
    await Promise.all([pumping && bounded(pumping, STEP_TIMEOUT_MS), ...[...this.layouts.values()].map(layout => bounded(layout, STEP_TIMEOUT_MS))])
  }

  /** Follow a tab of the takeover: it leaving, and pages it opens. */
  private join(group: Group, tabId: string, page: Page) {
    const onClose = () => this.left(group, tabId)
    const onPopup = (popup: Page) => { void this.opened(group, popup) }
    page.on('close', onClose)
    page.on('popup', onPopup)
    group.cleanup.push(() => { page.off('close', onClose); page.off('popup', onPopup) })
  }

  /** A tab of the takeover opened a page (a sign-in pop-up): it joins, and input and the stream move to it. */
  private async opened(group: Group, popup: Page) {
    let id: string
    try { id = await this.options.idFor(popup) } catch { return }
    if (group.ended || this.group !== group || !isRuntimeTabId(id) || popup.isClosed() || group.tabs.includes(id) || group.tabs.length >= MAX_CONTROL_TABS) return
    group.tabs.push(id)
    this.join(group, id, popup)
    this.focus(group, id, popup)
    // Laid out at the Fit size too: the user sees it in the same picture.
    if (group.viewport) this.layout(group, id)
  }

  /** A tab of the takeover closed. The tab handed over ends it; otherwise input returns to the newest tab left. */
  private left(group: Group, tabId: string) {
    if (group.ended || this.group !== group) return
    // A closed tab has no size to give back.
    group.fitted.delete(tabId)
    if (tabId === group.root) { this.end(group); this.lost(tabId); return }
    group.tabs = group.tabs.filter(id => id !== tabId)
    if (group.session?.tabId !== tabId) { this.report(group); return }
    for (const id of [...group.tabs].reverse()) {
      const page = this.options.getPage(id)
      if (page && !page.isClosed()) { this.focus(group, id, page); return }
    }
    this.end(group)
    this.lost(group.root)
  }

  /** Input goes to this tab of the takeover now. */
  private focus(group: Group, tabId: string, page: Page) {
    if (group.session) this.close(group.session)
    const session: Session = { tabId, page, keys: new Map(), buttons: new Set(), pointer: { x: Number.NaN, y: Number.NaN }, ended: false, cleanup: [], shownAt: 0 }
    group.session = session
    const gate = this.options.agentActivity(tabId)
    if (gate) {
      session.gate = gate
      void gate.then(() => {
        if (session.gate !== gate) return
        session.gate = undefined
        if (group.session === session && !session.ended) this.report(group)
      })
    }
    const events = this.options.events(page)
    if (events) session.cleanup.push(events.onDialog(dialog => { if (group.session === session && !session.ended) this.reportDialog(tabId, dialog) }))
    // The server takes the new current tab before its dialog (both travel in order on the control socket).
    this.report(group)
    // A dialog may already be waiting, for example one the agent's last action opened.
    const open = events?.dialogDetails()
    if (open) this.reportDialog(tabId, open)
  }

  /** Input to this tab ends: drop what is queued for it and release what the user still holds there. */
  private close(session: Session) {
    session.ended = true
    for (const done of session.cleanup.splice(0)) { try { done() } catch { /* page gone */ } }
    this.queue = this.queue.filter(item => item.session !== session)
    let finish!: () => void
    const released = new Promise<void>(resolve => { finish = resolve })
    this.releases.set(session.tabId, released)
    void released.then(() => { if (this.releases.get(session.tabId) === released) this.releases.delete(session.tabId) })
    this.push({ session, event: { kind: 'release_all' }, done: finish })
  }

  private end(group: Group) {
    group.ended = true
    if (this.group === group) this.group = undefined
    for (const done of group.cleanup.splice(0)) { try { done() } catch { /* page gone */ } }
    if (group.session && !group.session.ended) this.close(group.session)
    // Every tab laid out for Fit gets its own size back: pop-ups still open too.
    for (const tabId of [...group.fitted]) this.layout(group, tabId)
  }

  /**
   * Lay a tab of the takeover out at its Fit size, or give it its own size back once Fit or the
   * takeover ended. Changes to one tab run in order, and never under an agent action that was
   * already running there when the takeover began (its points would move), as for input.
   */
  private layout(group: Group, tabId: string) {
    const setViewport = this.options.setViewport
    if (!setViewport) return
    const viewport = group.ended ? undefined : group.viewport
    if (viewport) group.fitted.add(tabId)
    else if (!group.fitted.delete(tabId)) return
    const size = viewport ? { ...viewport } : null
    const before = [this.layouts.get(tabId), this.options.agentActivity(tabId)]
    const done: Promise<void> = Promise.all(before).then(() => setViewport(tabId, size)).catch(() => {})
    this.layouts.set(tabId, done)
    void done.then(() => { if (this.layouts.get(tabId) === done) this.layouts.delete(tabId) })
  }

  private report(group: Group) {
    const session = group.session
    if (group.ended || this.group !== group || !session) return
    this.options.onTabs([...group.tabs], session.tabId)
    this.options.sendEvent({ type: 'event', event: 'live_control_state', runtimeTabId: group.root, tabs: [...group.tabs], current: session.tabId, busy: !!session.gate })
  }

  private lost(tabId: string) {
    this.options.sendEvent({ type: 'event', event: 'live_control_lost', runtimeTabId: tabId, reason: 'tab_closed' })
  }

  private reportDialog(tabId: string, dialog: PageDialog | null) {
    const type = dialog?.type as LiveDialog['type'] | undefined
    let shown: LiveDialog | null = null
    if (dialog && type === 'passkey') shown = { type, message: '', request: dialog.request === 'create' ? 'create' : 'get', ...(dialog.origin ? { origin: dialog.origin } : {}) }
    // The server's origin and its realm (its own text, bounded), the scheme, the frame and the attempt; never a credential.
    else if (dialog && type === 'http_auth') shown = { type, message: '', origin: dialog.origin, realm: dialog.realm ?? '', scheme: dialog.scheme === 'digest' ? 'digest' : 'basic', frame: dialog.frame === 'iframe' ? 'iframe' : 'main', attempt: dialog.attempt ?? 1 }
    else if (dialog && type && DIALOG_TYPES.has(type))
      shown = { type, message: dialog.message.slice(0, MAX_LIVE_DIALOG_MESSAGE), ...(type === 'prompt' ? { defaultValue: (dialog.defaultValue ?? '').slice(0, MAX_LIVE_DIALOG_TEXT) } : {}) }
    this.options.sendEvent({ type: 'event', event: 'live_dialog', runtimeTabId: tabId, dialog: shown })
  }

  private push(item: Queued) {
    this.queue.push(item)
    if (this.pumping) return
    this.pumping = (async () => {
      while (this.queue.length) {
        const item = this.queue.shift()!
        const { session, event } = item
        try {
          // Input of an ended session never runs; its release does.
          if (event.kind !== 'release_all') {
            if (session.ended) continue
            // An agent action that was already running in this tab finishes first.
            if (session.gate) await session.gate
            if (session.ended) continue
          }
          await bounded(this.dispatch(session, event), STEP_TIMEOUT_MS)
        } finally { item.done?.() }
      }
    })().finally(() => { this.pumping = undefined })
  }

  /** The viewer's Command and Control keys mean the host's primary and secondary modifier when platforms differ. */
  private keyName(key: string, mac: boolean) {
    if (mac === this.options.hostMac) return key
    return key === 'Meta' ? 'Control' : key === 'Control' ? 'Meta' : key
  }
  private modifierMask(mask: number, mac: boolean) {
    if (mac === this.options.hostMac) return mask
    const { Control, Meta } = LIVE_MODIFIERS
    return (mask & ~(Control | Meta)) | (mask & Control ? Meta : 0) | (mask & Meta ? Control : 0)
  }

  private async dispatch(session: Session, event: Queued['event']): Promise<void> {
    const { page } = session
    if (page.isClosed()) return
    if (event.kind === 'release_all' || event.kind === 'release') { await this.releaseAll(session); return }
    const events = this.options.events(page)
    if (event.kind === 'dialog') { await this.answerDialog(events, event); return }
    // An open JavaScript dialog blocks the page: input would only wait behind it. The user answers it first.
    // An HTTP sign-in holds a navigation: the user answers it, or goes back, forward or reloads, which ends it (!799).
    if (events?.activeDialog() && (events.javascriptDialogOpen() || event.kind !== 'navigate')) return
    // Show the tab in its window on the browser's computer, where Chrome shows its passkey prompt for it.
    if (event.kind === 'show') { if (events?.passkeyPrompt()) await this.show(session, events); return }
    // The browser's own controls. A reload or navigation also ends a passkey prompt.
    if (event.kind === 'navigate') { await this.navigate(page, event.action); return }
    // Chrome drops the page's input while it shows a passkey prompt: the user completes or cancels it first.
    if (events?.passkeyPrompt()) return
    switch (event.kind) {
      case 'mouse': {
        await this.syncModifiers(session, this.modifierMask(event.modifiers, event.mac))
        if (await this.routedMouse(session, event)) return
        if (event.type === 'move' || session.pointer.x !== event.x || session.pointer.y !== event.y) {
          session.pointer = { x: event.x, y: event.y }
          await page.mouse.move(event.x, event.y)
        }
        if (event.type === 'down') {
          session.buttons.add(event.button)
          await page.mouse.down({ button: event.button, clickCount: event.clickCount })
        } else if (event.type === 'up' && session.buttons.delete(event.button)) {
          await page.mouse.up({ button: event.button, clickCount: event.clickCount })
        }
        return
      }
      case 'wheel':
        await this.syncModifiers(session, this.modifierMask(event.modifiers, event.mac))
        if (await this.routedWheel(session, event)) return
        if (session.pointer.x !== event.x || session.pointer.y !== event.y) {
          session.pointer = { x: event.x, y: event.y }
          await page.mouse.move(event.x, event.y)
        }
        await page.mouse.wheel(event.deltaX, event.deltaY)
        return
      case 'key': {
        const key = this.keyName(event.key, event.mac)
        const id = event.code || key
        if (event.type === 'up') {
          const pressed = session.keys.get(id)
          if (pressed === undefined) return
          session.keys.delete(id)
          await page.keyboard.up(pressed)
          return
        }
        // Record before awaiting, so a release that runs meanwhile still lifts this key.
        session.keys.set(id, key)
        try {
          await page.keyboard.down(key)
        } catch (error) {
          session.keys.delete(id)
          // A character outside Playwright's key table (é on many layouts, emoji) is typed as text.
          if (error instanceof Error && /Unknown key/.test(error.message) && [...key].length === 1) await page.keyboard.insertText(key)
        }
        return
      }
      case 'text':
        await page.keyboard.insertText(event.text)
        return
    }
  }

  /**
   * The route for input at a point of the page, when no press holds the pointer elsewhere: the
   * cross-site frame of a restored document under it, or none (the page's input). Leaving a frame
   * forgets its route; the page's input then moves to the point first.
   */
  private async routeAt(session: Session, x: number, y: number): Promise<Route | undefined> {
    const route = session.route
    if (route?.buttons.size) return route
    // A press that went through the page keeps going there until its release.
    if (session.buttons.size) return undefined
    const found = await FrameTarget.at(session.page, { x, y }, route?.target)
    if (found?.target === route?.target && route) {
      route.offset = found!.offset
      return route
    }
    if (route) this.unroute(session)
    if (!found) return undefined
    session.route = { target: found.target, offset: found.offset, buttons: new Set() }
    return session.route
  }

  private unroute(session: Session) {
    const route = session.route
    if (!route) return
    session.route = undefined
    route.target.dispose()
    void route.drag?.stop()
    // Playwright's mouse did not see the pointer in the frame: it moves to the next point first.
    session.pointer = { x: Number.NaN, y: Number.NaN }
  }

  /**
   * Pointer input that goes to the target of a cross-site frame of a document restored from the
   * back/forward cache, at the frame's own coordinates (frame-input.ts, !834): Chrome may still map
   * the page's coordinates into such a frame by its position from before the restore. A press there,
   * and everything until its release, goes to that frame, as Chrome's mouse capture has it; an HTML
   * drag that it starts is intercepted, as Playwright's mouse has it, and carried on with drag events
   * there. False: the page's input, as before.
   */
  private async routedMouse(session: Session, event: Extract<LiveInputEvent, { kind: 'mouse' }>): Promise<boolean> {
    const route = await this.routeAt(session, event.x, event.y)
    if (!route) return false
    const modifiers = this.modifierMask(event.modifiers, event.mac)
    const local = { x: event.x - route.offset.x, y: event.y - route.offset.y }
    const moved = event.type === 'move' || session.pointer.x !== event.x || session.pointer.y !== event.y
    session.pointer = { x: event.x, y: event.y }
    const data = route.buttons.size ? route.drag?.data : undefined
    if (moved) {
      if (data) {
        await route.target.drag(route.entered ? 'dragOver' : 'dragEnter', local, data, modifiers)
        route.entered = true
      } else await route.target.move(local, buttonBits(route.buttons), modifiers)
      if (route.buttons.size) route.moved = true
    }
    if (event.type === 'down') {
      if (!route.buttons.size) {
        route.drag = await DragInterception.start(session.page)
        route.moved = false
      }
      route.buttons.add(event.button)
      await route.target.press(local, event.button, event.clickCount, buttonBits(route.buttons), modifiers)
    } else if (event.type === 'up' && route.buttons.has(event.button)) {
      // Chrome hands over a drag that a move with the button held started a moment after that move.
      const dragged = route.buttons.size === 1 ? (data ?? (route.moved ? await route.drag?.wait(DRAG_HANDOVER_MS) : undefined)) : undefined
      route.buttons.delete(event.button)
      if (dragged) {
        if (!route.entered) await route.target.drag('dragEnter', local, dragged, modifiers)
        await route.target.drag('drop', local, dragged, modifiers)
      }
      await route.target.release(local, event.button, event.clickCount, buttonBits(route.buttons), modifiers)
      if (!route.buttons.size) {
        await route.drag?.stop()
        route.drag = undefined
        route.entered = false
      }
    }
    return true
  }

  /** Wheel input over a cross-site frame of a restored document goes to its target, as `routedMouse` has it. */
  private async routedWheel(session: Session, event: Extract<LiveInputEvent, { kind: 'wheel' }>): Promise<boolean> {
    const route = await this.routeAt(session, event.x, event.y)
    if (!route) return false
    const modifiers = this.modifierMask(event.modifiers, event.mac)
    const local = { x: event.x - route.offset.x, y: event.y - route.offset.y }
    if (session.pointer.x !== event.x || session.pointer.y !== event.y) {
      session.pointer = { x: event.x, y: event.y }
      await route.target.move(local, buttonBits(route.buttons), modifiers)
    }
    await route.target.wheel(local, event.deltaX, event.deltaY, modifiers)
    return true
  }

  /** Pointer events carry the viewer's modifier state; bring the page's pressed modifiers in line (a key up may have gone elsewhere). */
  private async syncModifiers(session: Session, mask: number) {
    for (const [name, bit] of MODIFIERS) {
      const held = [...session.keys].filter(([, key]) => key === name)
      if (mask & bit) {
        if (held.length) continue
        session.keys.set(`modifier:${name}`, name)
        await session.page.keyboard.down(name)
      } else if (held.length) {
        for (const [id] of held) session.keys.delete(id)
        await session.page.keyboard.up(name)
      }
    }
  }

  /** Back, forward or reload, without waiting for the page to load (the stream shows it arriving). */
  private async navigate(page: Page, action: 'reload' | 'back' | 'forward') {
    const options = { waitUntil: 'commit' as const, timeout: STEP_TIMEOUT_MS }
    await (action === 'back' ? page.goBack(options) : action === 'forward' ? page.goForward(options) : page.reload(options)).catch(() => {})
  }

  /**
   * While the page asks for a passkey: make the tab the active one of its window and bring that
   * window forward, restoring it if minimized. Agent tabs usually sit in the background, and Chrome
   * shows a tab's passkey prompt only while the tab is active. Nothing changes in the page.
   */
  private async show(session: Session, events: BrowserPageEvents) {
    const now = Date.now()
    if (now - session.shownAt < SHOW_INTERVAL_MS) return
    session.shownAt = now
    const { page } = session
    const shared = events.session()
    const cdp = shared ?? await page.context().newCDPSession(page).catch(() => undefined)
    try {
      if (cdp) {
        const { windowId } = await cdp.send('Browser.getWindowForTarget')
        const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId })
        if (bounds.windowState === 'minimized') await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      }
    } catch { /* Window control is best effort; activating the tab still helps. */ }
    finally { if (cdp && cdp !== shared) await cdp.detach().catch(() => {}) }
    await page.bringToFront().catch(() => {})
  }

  private async releaseAll(session: Session) {
    const buttons = [...session.buttons], keys = new Set(session.keys.values())
    session.buttons.clear()
    session.keys.clear()
    // A press in a cross-site frame's own target is released there, and a drag it started cancelled.
    const route = session.route
    if (route) {
      const local = { x: session.pointer.x - route.offset.x, y: session.pointer.y - route.offset.y }
      const at = Number.isFinite(local.x) && Number.isFinite(local.y) ? local : { x: 0, y: 0 }
      if (route.drag?.data && route.buttons.size) await route.target.drag('dragCancel', at, route.drag.data).catch(() => {})
      for (const button of [...route.buttons]) {
        route.buttons.delete(button)
        await route.target.release(at, button, 1, buttonBits(route.buttons)).catch(() => {})
      }
      this.unroute(session)
    }
    for (const button of buttons) await session.page.mouse.up({ button }).catch(() => {})
    for (const key of keys) await session.page.keyboard.up(key).catch(() => {})
  }

  private async answerDialog(events: BrowserPageEvents | undefined, event: { accept: boolean; text?: string; username?: string; password?: string }) {
    if (!events) return
    const dialog = events.activeDialog(), details = events.dialogDetails()
    // An HTTP sign-in: what the user typed in the viewer's card, used once and never kept or logged (!799).
    if (dialog && details?.type === 'http_auth') {
      const typed = event.accept && event.username !== undefined && event.password !== undefined ? { username: event.username, password: event.password } : undefined
      await events.handleDialog({ dialogId: dialog.dialogId, decision: event.accept ? 'accept' : 'dismiss' }, 'viewer', { typed })
      return
    }
    if (dialog && details) {
      const prompt = details.type === 'prompt' && event.accept && event.text !== undefined
      await events.handleDialog({ dialogId: dialog.dialogId, decision: event.accept ? 'accept' : 'dismiss', ...(prompt ? { promptText: event.text } : {}) }, 'viewer')
      return
    }
    // A passkey prompt can only be cancelled from here: completing it needs the browser's computer.
    const passkey = events.passkeyPrompt()
    if (passkey && !event.accept) await events.handleDialog({ dialogId: passkey.dialogId, decision: 'dismiss' }, 'viewer')
  }
}
