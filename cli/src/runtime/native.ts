import type { BrowserContext, ElementHandle, Frame, Page, Download } from 'playwright-core'
import { BrowserRuntime, NAVIGATION_LOADING_RECOVERY, type BrowserAction, type BrowserContextOptions } from '../browser/browser-runtime'
import type { DownloadGuard } from '../browser/download-guard'
import { parseUploadTarget, uploadRefusal } from '../browser/upload-input'
import { installCancellation, withCancellation } from './cancellation'
import { notDispatchedFault, RuntimeFault, USER_IN_CONTROL_RECOVERY, type ScreenshotStage } from './failures'
import { followNewDocuments } from './frame-documents'
import type { BrowserSessionsAccess, CommandScope, DownloadOwner, RuntimeAccess, RuntimePlugin, RuntimeTarget } from './plugins'
import { isBrowserSessionOperation } from '../../../shared/browser-sessions'
import { MAX_IMAGE_DIMENSION } from '../../../shared/protocol'

export const BROWSER_OPERATIONS = ['list_tabs','open_tab','close_tab','navigate','history','present','set_viewport','read_page','screenshot','inspect','capabilities','mouse_click','move_mouse','hover','drag','scroll','form_input','keyboard','keyboard_type','select_text','edit_text','batch','wait_for','events','handle_dialog','diagnostics','run_js','export_page','clipboard','webmcp_list','webmcp_call','tab_lifecycle','create_session','list_sessions','end_session'] as const
const scopeKey = (s: CommandScope) => JSON.stringify([s.browserId,s.tokenId,s.sessionKey,s.instanceId])
/** What a frame's key follows (see NativeRuntime.frameSerials): every navigation of the frame, or only its new documents. */
type FrameKeyKind = 'navigation' | 'document'
const FRAME_KEY = /^(\d+)([.:])\d+$/
/** The CLI could not open its browser sessions (for example an unreadable sessions file); it says why in its terminal. */
const SESSIONS_UNAVAILABLE = 'Browser sessions are unavailable in this browser right now; the terminal that runs browser-mcp says why. Tell the user. Tabs of the default session keep working.'
export class NativeRuntime implements RuntimeAccess {
  readonly engine: BrowserRuntime
  readonly plugins: RuntimePlugin[] = []
  private owners = new Map<string, CommandScope>()
  // Owner of a recently closed tab, so a download it started (for example a popup
  // that closes itself after its download begins) still belongs to that session.
  private closedOwners = new Map<Page, CommandScope>()
  /**
   * The tab's own documents: main-frame navigations and handoffs, without its frames' navigations
   * (ads, embeds, lazily loaded frames). What a queued request compares (!823): a frame that commits
   * a document while the request waits leaves the tab's document, and the request, as they were.
   */
  private documents = new Map<string, number>()
  /**
   * What each frame shows (!824, !832), for what is bound to it. A frame gets a serial when it is
   * first bound, and counts its navigations and the new documents among them. Two keys follow it:
   * - `serial.navigations` ends with every navigation of the frame, also a same-document one
   *   (history.pushState, a fragment change): a vault's values and their exports.
   * - `serial:documents` ends only when a new document commits in the frame (a load, a reload, a
   *   restore from the back/forward cache): files attached to an input, which the input and the
   *   page's File objects keep using across same-document navigations. Where Playwright's events
   *   do not tell the two apart (frame-documents.ts), every navigation counts as a new document.
   * Both end when the frame goes away, so a new document of the main frame ends every key of the
   * tab, since its frames go with it; another frame's navigation leaves them.
   */
  private frameSerials = new WeakMap<Frame, number>()
  private frameNavigations = new WeakMap<Frame, number>()
  private frameDocuments = new WeakMap<Frame, number>()
  /** Frames whose new documents frame-documents.ts tells apart from their same-document navigations. */
  private followedFrames = new WeakSet<Frame>()
  private nextFrameSerial = 0
  private tracking = new WeakMap<Page, Promise<void>>()
  private ended = new Set<string>()
  private epochs = new Map<string,number>()
  private controllers = new Map<string,Set<AbortController>>()
  private disconnected = false
  private connectionEpoch = 0
  // Pending download admission must not cross an ownership revocation, even if
  // the tab is claimed again while asynchronous page tracking settles. Revoking a
  // tab's owner bumps that page's epoch. Every revocation also bumps the global
  // epoch, which refuses downloads that would otherwise be admitted as unowned
  // user downloads (their owner may have been inherited from a revoked session).
  // Closing an unrelated tab is not a revocation and no longer refuses admission.
  private pageEpochs = new WeakMap<Page, number>()
  private revocationEpoch = 0
  private operations = new Map<string,AbortController>()
  private hooks: Promise<unknown> = Promise.resolve()
  browserId?: string
  /**
   * Takeover: the tabs the user controls through live view (the tab the server named,
   * and pages it opened during the takeover). Every agent operation on them is refused
   * before dispatch (handing a tab over permanently with release_tab and ending the
   * session stay possible).
   */
  userControlledTabs: ReadonlySet<string> = new Set()
  /** Isolated browser sessions (browser/browser-sessions.ts), once the CLI created their manager. */
  sessions?: BrowserSessionsAccess
  /** The isolated browser sessions' Chrome contexts this runtime follows besides its own default one. */
  private readonly attached = new Map<BrowserContext, { downloads: DownloadGuard; onPage: (page: Page) => void; detach: (() => void)[] }>()
  constructor(readonly context: BrowserContext, readonly instanceId: string, directory: string, readonly serverOrigin: string, passkeyDetection = true, screenshotMaxEdge = MAX_IMAGE_DIMENSION) {
    installCancellation(context)
    this.engine = new BrowserRuntime(context, directory, `${directory}.uploads`, (download,page,downloadId) => this.download(download,page,downloadId), async page=>this.assertPageAvailable(page), passkeyDetection, screenshotMaxEdge)
    // A site's HTTP sign-in is held for an answer through the runtime (!799) while it is connected and an
    // agent acts in the tab, owns it, or the user controls it in live view; Chrome shows its own prompt otherwise.
    this.engine.httpAuthPolicy = (tabId, acting) => !this.disconnected && (acting || this.owners.has(tabId) || this.userControlledTabs.has(tabId))
    context.on('page', page => { void this.track(page) })
    for (const page of context.pages()) void this.track(page)
  }
  /**
   * Follow an isolated browser session's Chrome: its tabs become tabs of this runtime, with the
   * same ownership, scope and plugin rules, and its downloads are captured from its own spool.
   */
  attachContext(context: BrowserContext, options: BrowserContextOptions & { downloads: DownloadGuard }) {
    if (context === this.context || this.attached.has(context)) return
    installCancellation(context)
    const onPage = (page: Page) => { void this.track(page) }
    const detach = this.plugins.flatMap(plugin => plugin.onDownloadSpool ? [plugin.onDownloadSpool(options.downloads)] : [])
    this.attached.set(context, { downloads: options.downloads, onPage, detach })
    this.engine.addContext(context, options)
    context.on('page', onPage)
    for (const page of context.pages()) void this.track(page)
  }
  /** Stop following a browser session's Chrome before it closes; returns the IDs of its tabs. */
  detachContext(context: BrowserContext): string[] {
    const entry = this.attached.get(context)
    if (!entry) return []
    this.attached.delete(context)
    context.off('page', entry.onPage)
    for (const detach of entry.detach) detach()
    return this.engine.removeContext(context)
  }
  /** The download spool of an isolated browser session's page; undefined for the default session's. */
  private spoolOf(page: Page) { return this.attached.get(page.context())?.downloads }
  private allPages() { return [this.context, ...this.attached.keys()].flatMap(context => context.pages()) }
  private enqueue(work: () => Promise<unknown>) { this.hooks = this.hooks.then(work).catch(() => { this.disconnected = true }); }
  private track(page: Page): Promise<void> {
    let pending=this.tracking.get(page)
    if(!pending) { pending=this.trackPage(page);this.tracking.set(page,pending) }
    return pending
  }
  private async trackPage(page: Page) {
    const id = await this.engine.idFor(page)
    this.documents.set(id, 0)
    const opener = await page.opener()
    if (opener) { await this.track(opener); const openerId=await this.engine.idFor(opener), owner=this.owners.get(openerId); if(owner)this.owners.set(id,{...owner}) }
    // What was bound to a document that ended ends with it: the plugins check what they hold (!824).
    const documentEnded = () => this.enqueue(async () => { for (const plugin of this.plugins) await plugin.onNavigation?.(id) })
    page.on('framenavigated', (frame) => {
      this.frameNavigations.set(frame,(this.frameNavigations.get(frame) ?? 0) + 1)
      // A followed frame counted its new document already, just before this event (!832).
      if (!this.followedFrames.has(frame)) this.frameDocuments.set(frame,(this.frameDocuments.get(frame) ?? 0) + 1)
      if (!frame.parentFrame()) this.documents.set(id,(this.documents.get(id) ?? 0) + 1)
      documentEnded()
    })
    // A removed frame takes its document along.
    page.on('framedetached', documentEnded)
    page.on('close', () => {
      const owner = this.owners.get(id)
      if (owner) { this.closedOwners.set(page, owner); setTimeout(() => this.closedOwners.delete(page), 60_000).unref?.() }
      this.documents.delete(id); this.owners.delete(id)
      this.enqueue(async () => { for (const plugin of this.plugins) await plugin.onTabClose?.(id) })
    })
  }
  /** The frame's serial, given when it is first bound; from then on its new documents are followed (see frameSerials). */
  private serialOf(frame: Frame): number {
    let serial = this.frameSerials.get(frame)
    if (serial === undefined) {
      serial = ++this.nextFrameSerial; this.frameSerials.set(frame, serial)
      if (followNewDocuments(frame, () => this.frameDocuments.set(frame,(this.frameDocuments.get(frame) ?? 0) + 1))) this.followedFrames.add(frame)
    }
    return serial
  }
  /** The key of what `frame` shows now (see frameSerials). */
  private keyOf(frame: Frame, kind: FrameKeyKind): string {
    const serial = this.serialOf(frame)
    return kind === 'navigation' ? `${serial}.${this.frameNavigations.get(frame) ?? 0}` : `${serial}:${this.frameDocuments.get(frame) ?? 0}`
  }
  /** The frame of `page` that still shows `key`, if any, and which kind of key it is. */
  private frameShowing(page: Page, key: string): { frame: Frame; kind: FrameKeyKind } | undefined {
    const match = FRAME_KEY.exec(key)
    if (!match) return undefined
    const serial = Number(match[1]), kind: FrameKeyKind = match[2] === ':' ? 'document' : 'navigation'
    const frame = page.frames().find(candidate => this.frameSerials.get(candidate) === serial)
    return frame && !frame.isDetached() && this.keyOf(frame, kind) === key ? { frame, kind } : undefined
  }
  documentCurrent(tabId: string, document: string): boolean {
    let page: Page
    try { page = this.engine.page(tabId) } catch { return false }
    return !page.isClosed() && !!this.frameShowing(page, document)
  }
  private revokeOwnership(tabId: string) {
    this.owners.delete(tabId)
    let page: Page | undefined
    try { page = this.engine.page(tabId) } catch { return }
    this.pageEpochs.set(page, (this.pageEpochs.get(page) ?? 0) + 1)
  }
  private async download(download: Download, page: Page, downloadId: string): Promise<Record<string, unknown>> {
    const spool = this.spoolOf(page)
    // Synchronously, before any await: lets the data plugin tell page downloads
    // from downloads Playwright never surfaced.
    for (const plugin of this.plugins) plugin.observeDownload?.(download, spool)
    const pageEpoch=this.pageEpochs.get(page)??0, revocationEpoch=this.revocationEpoch, connectionEpoch=this.connectionEpoch
    let id!: string, owner!: DownloadOwner
    try {
      await this.track(page)
      id = await this.engine.idFor(page)
      const scope = this.owners.get(id) ?? this.closedOwners.get(page)
      if (connectionEpoch!==this.connectionEpoch || (this.pageEpochs.get(page)??0)!==pageEpoch) throw new Error('Download ownership changed')
      if (scope) { this.validateScope(scope); owner = { kind:'session', scope:{...scope} } }
      // An open tab without an owner is a user tab. Like the tab itself, its
      // download is available to every session of this runtime.
      else if (!page.isClosed() && revocationEpoch===this.revocationEpoch && !this.disconnected) owner = { kind:'user' }
      else throw new Error('Download ownership changed')
    } catch {
      await this.discardDownload(download, spool)
      return { state:'canceled', readiness:'unavailable', code:'download_scope_unavailable' }
    }
    const handler = this.plugins.find(p => p.onDownload)
    if (!handler) { await this.discardDownload(download, spool); return { state:'canceled', readiness:'unavailable', code:'capture_unavailable' } }
    // No await between validation and plugin reservation: revocation either
    // precedes admission or sees the synchronously registered capture resource.
    return handler.onDownload!(download,id,owner,downloadId,spool)
  }
  private async discardDownload(download: Download, spool?: DownloadGuard) {
    const plugin = this.plugins.find(p => p.discardDownload)
    if (plugin) await plugin.discardDownload!(download, spool).catch(() => {})
    else await download.cancel().catch(() => {})
  }
  scopeEpoch(scope: CommandScope) { this.validateScope(scope); return this.epochs.get(scopeKey(scope))??0 }
  validateScope(scope: CommandScope) {
    if (!scope || Object.entries(scope).some(([key, v]) => key === 'readOnly' ? typeof v !== 'boolean' : typeof v !== 'string' || !v) || !scope.browserId || !scope.tokenId || !scope.sessionKey || scope.instanceId !== this.instanceId || (this.browserId && scope.browserId !== this.browserId) || this.ended.has(scopeKey(scope)) || this.disconnected) throw new Error('Invalid or revoked runtime scope')
  }
  // Availability is not a document-origin policy. The authenticated controller
  // may use any target Chrome exposes in this context; scope/ownership below
  // still applies. In particular, tab management never inspects the old document.
  assertPageAvailable(page: Page) {
    if (page.isClosed()) throw new RuntimeFault('tab_closed','Use browser_list_tabs to choose an open tab.',true)
  }
  async resolveTarget(tabId: string, scope: CommandScope, frames: string[] = []): Promise<RuntimeTarget> {
    return await this.locate(tabId, scope, frames, 'navigation')
  }
  /** The tab's main frame, or the frame `frames` names, bound to its key of `kind` (see frameSerials). */
  private async locate(tabId: string, scope: CommandScope, frames: string[], kind: FrameKeyKind): Promise<RuntimeTarget> {
    this.validateScope(scope)
    const page = await this.claimPage(tabId,scope)
    await this.track(page); this.assertPageAvailable(page)
    // A plugin reads or acts in the page (a capture, an attachment): not while the main frame loads another page, whose commit Chrome would hold that for (!845).
    const loading = await this.engine.pageEvents(page)?.loadingPage()
    if (loading) throw new RuntimeFault('navigation_loading',NAVIGATION_LOADING_RECOVERY,true,{pendingNavigation:loading},true)
    let frame = page.mainFrame()
    for (const selector of frames) {
      const locator = frame.locator(selector)
      // Nothing has been dispatched yet: a frames selector that does not identify one loaded iframe is a definite refusal (!729).
      if (await locator.count() !== 1) throw new RuntimeFault('frame_not_found','Pass frames selectors, outermost first, that each match exactly one loaded iframe; browser_read_page shows the frames. Nothing was dispatched.',true,undefined,true)
      const handle = await locator.elementHandle()
      const next = await handle?.contentFrame(); await handle?.dispose()
      if (!next) throw new RuntimeFault('frame_not_found','Pass frames selectors, outermost first, that each match exactly one loaded iframe; browser_read_page shows the frames. Nothing was dispatched.',true,undefined,true)
      frame = next
    }
    return this.bound(page, frame, tabId, scope, kind)
  }
  /** The frame that still shows `document` of the tab (either kind of key), claimed for `scope`, as resolveTarget gives it (!824). */
  async resolveDocument(tabId: string, scope: CommandScope, document: string): Promise<RuntimeTarget> {
    this.validateScope(scope)
    const page = await this.claimPage(tabId,scope)
    await this.track(page); this.assertPageAvailable(page)
    const shown = this.frameShowing(page, document)
    if (!shown) throw new Error('Stale document or scope')
    return this.bound(page, shown.frame, tabId, scope, shown.kind, document)
  }
  /**
   * A target bound to what `frame` shows, by its key of `kind`: assertCurrent refuses once that key
   * ended, the scope or this session's ownership of the tab changed (also when it was handed off and
   * claimed again), or the tab closed. Other frames' navigations leave it current (!824).
   */
  private bound(page: Page, frame: Frame, tabId: string, scope: CommandScope, kind: FrameKeyKind, document = this.keyOf(frame, kind)): RuntimeTarget {
    const scopeEpoch=this.epochs.get(scopeKey(scope))??0, pageEpoch=this.pageEpochs.get(page)??0
    const assertCurrent = () => {
      this.validateScope(scope); this.assertPageAvailable(page)
      const owner = this.owners.get(tabId)
      if ((this.epochs.get(scopeKey(scope))??0)!==scopeEpoch || (this.pageEpochs.get(page)??0)!==pageEpoch || frame.isDetached() || this.keyOf(frame, kind) !== document || !owner || scopeKey(owner) !== scopeKey(scope)) throw new Error('Stale document or scope')
    }
    return { page, frame, tabId, document, generation: this.frameNavigations.get(frame) ?? 0, assertCurrent }
  }
  /**
   * The file input a staged upload goes to. Everything here happens before any
   * file is attached, so each refusal is definite and retry-safe (!729).
   */
  async resolveUploadTarget(tabId: string, args: Record<string,unknown>, scope: CommandScope) {
    // Bound to documents, not navigations: a same-document navigation keeps the input (!832).
    const target = await this.locate(tabId,scope,Array.isArray(args.frames) ? args.frames as string[] : [],'document')
    let parsed: ReturnType<typeof parseUploadTarget>
    try { parsed = parseUploadTarget(args) } catch (error) { throw new RuntimeFault('invalid_browser_input','Pass exactly one of ref, selector or chooserId for the file input. Nothing was attached.',true,{problem:(error instanceof Error?error.message:'Invalid file input target.').slice(0,300)},true) }
    const element = parsed.chooserId ? this.engine.pageEvents(target.page).chooser(parsed.chooserId) : await this.fileInputElement(target.frame, parsed)
    try {
      const frame = await element.ownerFrame()
      if (!frame || frame.isDetached()) throw uploadRefusal.changed()
      // The files belong to the input's own document, and stay while it does (!824, !832).
      const input = this.bound(target.page, frame, tabId, scope, 'document')
      const assertCurrent = () => { target.assertCurrent(); input.assertCurrent() }
      const info = await element.evaluate(el => ({ file: el instanceof HTMLInputElement && el.type === 'file' && !el.webkitdirectory && el.isConnected, multiple: el instanceof HTMLInputElement && el.multiple }))
      try { assertCurrent() } catch { throw uploadRefusal.changed() }
      if (!info.file) throw uploadRefusal.notFileInput()
      const files = Array.isArray(args.fileIds) ? args.fileIds.length : 1
      if (files > 1 && !info.multiple) throw uploadRefusal.single(files)
      return { ...input, assertCurrent, element, release: () => element.dispose() }
    } catch (e) { await element.dispose(); throw notDispatchedFault(e) }
  }
  /** The one element a ref or selector names. A selector is waited for, as Playwright waits; a ref the page no longer has does not come back. */
  private async fileInputElement(frame: Frame, parsed: { ref?: string; selector?: string }): Promise<ElementHandle> {
    const locator = frame.locator(parsed.ref ? `aria-ref=${parsed.ref}` : parsed.selector!)
    try {
      let count = await locator.count()
      if (!count && parsed.selector) { await locator.first().waitFor({ state: 'attached', timeout: 5000 }); count = await locator.count() }
      if (count > 1) throw uploadRefusal.ambiguous(count)
      const element = count ? await locator.elementHandle({ timeout: 5000 }) : null
      if (!element) throw uploadRefusal.notFound()
      return element
    } catch (error) {
      if (error instanceof RuntimeFault) throw error
      if (error instanceof Error && error.name === 'TimeoutError') throw uploadRefusal.notFound()
      // Playwright's text is never returned: it can quote the page.
      if (parsed.selector && error instanceof Error && /selector/i.test(error.message) && !/closed|detached|destroyed/i.test(error.message)) throw uploadRefusal.invalidSelector()
      throw notDispatchedFault(error)
    }
  }
  /** pageState.lastAction for work a plugin dispatched to the page itself, such as attaching files (!586). */
  noteAction(tabId: string, operation: string) { this.engine.noteAction(tabId, operation) }
  async tabPage(tabId: string, scope: CommandScope): Promise<Page> {
    const page = await this.claimPage(tabId, scope)
    await this.track(page); this.assertPageAvailable(page)
    return page
  }
  async suppressDiagnostics<T>(tabId: string, work: () => Promise<T>): Promise<T> {
    const events = this.engine.pageEvents(this.engine.page(tabId))
    events.diagnosticsSuppressed = true
    try { return await work() } finally {
      // Drain protocol event delivery before re-enabling. Existing captured entries
      // are metadata-only during the whole transaction.
      await new Promise(resolve => setTimeout(resolve,50)); events.diagnosticsSuppressed = false
    }
  }
  private async claimPage(tabId: string, scope: CommandScope): Promise<Page> {
    this.validateScope(scope)
    this.sessions?.assertTabAvailable(tabId)
    let page: Page
    try { page = this.engine.page(tabId) } catch { throw new RuntimeFault('tab_closed','Use browser_list_tabs to choose an open tab.',true) }
    // Finish opener-owner inheritance before checking/claiming a new popup.
    await this.track(page);this.validateScope(scope)
    const owner = this.owners.get(tabId)
    if (owner && scopeKey(owner) !== scopeKey(scope)) throw new RuntimeFault('scope_rejected','Use a tab owned by this session.',true)
    // A read-only session reads a tab without making it its own: other sessions keep using it.
    if (!scope.readOnly) this.owners.set(tabId,{...scope})
    return page
  }
  async targetCapabilities(tabId: string, scope: CommandScope) {
    const page=await this.claimPage(tabId,scope)
    const urls=page.frames().map(frame=>frame.url())
    let pdf=urls.some(url=>url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'))
    // Metadata helps identify extensionless PDFs too. Failure is not a policy
    // denial or proof that other APIs (e.g. navigation/screenshot) are unavailable.
    let frameMetadataAvailable=false
    const cdp=await page.context().newCDPSession(page).catch(()=>undefined)
    try {
      if(cdp) {
        const {frameTree}=await cdp.send('Page.getFrameTree')
        const visit=(tree:typeof frameTree)=>{pdf ||= tree.frame.mimeType==='application/pdf';for(const child of tree.childFrames??[])visit(child)}
        visit(frameTree);frameMetadataAvailable=true
      }
    } catch {} finally { await cdp?.detach().catch(()=>undefined) }
    const possiblePdf=pdf||/\.pdf(?:[?#]|$)/i.test(page.url())
    const internal=urls.some(url=>/^(?:chrome(?:-untrusted|-extension)?|devtools|about):/.test(url)&&!/^about:(?:blank|srcdoc)(?:[?#]|$)/.test(url))
    return {
      targetKind:pdf?'pdf_viewer':possiblePdf?'possible_pdf':internal?'internal':/^https?:/.test(page.url())?'web':'document',
      documentAccess:'owner_authorized',targetPolicyRestricted:false,
      pageToolsSupported:null,capabilityProbe:'metadata_and_webmcp',frameMetadataAvailable,
      pdfDetected:pdf,requiresDocumentTools:possiblePdf?true:null,
      supportNote:'No URL, frame or opener policy denies this target. null means unprobed; each operation depends on the interfaces Chrome exposes, not the document scheme. Tab navigation does not require document inspection.',
      ...(possiblePdf?{retrieval:{tool:'browser_create_download',source:'browser_list_downloads'},recovery:'PDF viewer DOM may expose only viewer controls, not document text. Use screenshots for rendered content where Chrome supports them. For original bytes use the viewer or website download control, then browser_list_downloads and browser_create_download. Text/HTML export describes the viewer; PDF export prints the page, not the original file. No cookies are forwarded or URLs replayed automatically.'}:{}),
    }
  }
  async closeBlockedTab(tabId: string, scope: CommandScope, operationId: string) {
    this.validateScope(scope)
    const owner=this.owners.get(tabId)
    if(!owner||scopeKey(owner)!==scopeKey(scope))throw new RuntimeFault('scope_rejected','Recovery is limited to the blocked operation owner.',true)
    const page=this.engine.page(tabId)
    // Playwright closes through the browser-level Target domain, not page JS.
    await page.close({runBeforeUnload:false})
    if(!page.isClosed())throw new Error('Tab closure unconfirmed')
    this.operations.get(operationId)?.abort(new Error('Blocked target closed by approved recovery'))
    return {closed:true}
  }
  private assertAgentControl(tabId: unknown, op: string | undefined) {
    if (typeof tabId === 'string' && this.userControlledTabs.has(tabId) && op !== 'release_tab' && op !== 'session_end')
      throw new RuntimeFault('user_in_control', USER_IN_CONTROL_RECOVERY, true)
  }
  /** Capture identity locally, without contacting a possibly stalled renderer or claiming an unowned tab. */
  admissionGuard(args: Record<string,unknown>, scope: CommandScope, op?: string): (checkDocument?:boolean) => void {
    const epoch=this.scopeEpoch(scope), connectionEpoch=this.connectionEpoch
    const tabId=typeof args.tabId==='string'?args.tabId:undefined
    // A tab of an ended browser session is refused as such, not as a vanished target.
    if(tabId)this.sessions?.assertTabAvailable(tabId)
    const page=tabId?this.engine.page(tabId):undefined
    const admittedDocument=tabId?this.documents.get(tabId):undefined
    return (checkDocument=true) => {
      if(this.scopeEpoch(scope)!==epoch || this.connectionEpoch!==connectionEpoch)
        throw new RuntimeFault('scope_rejected','Scope or connection changed while waiting; submit a fresh authorized request.',true)
      // Checked at admission, at the head of the queue and before every dispatch (batch steps too).
      this.assertAgentControl(tabId,op)
      if(tabId) {
        this.sessions?.assertTabAvailable(tabId)
        let current:Page
        try { current=this.engine.page(tabId) } catch { throw new RuntimeFault('tab_closed','Select an open tab before submitting a new request.',true) }
        if(current!==page || (checkDocument&&this.documents.get(tabId)!==admittedDocument))
          throw new RuntimeFault('stale_queued_target','The target document changed while waiting. Observe it again before submitting a new request.',true)
        const owner=this.owners.get(tabId)
        if(owner && scopeKey(owner)!==scopeKey(scope))throw new RuntimeFault('scope_rejected','The target is no longer owned by this session.',true)
      }
    }
  }
  cancelOperation(operationId:string) { this.operations.get(operationId)?.abort(new Error('Runtime operation interrupted; page effects remain uncertain')) }
  async execute(op: string, args: Record<string,unknown>, scope: CommandScope, operationId: string, beforeDispatch?:()=>void, screenshotStage?:(stage:ScreenshotStage)=>void): Promise<unknown> {
    if(op==='session_end'){await this.endSession(scope);return {ended:true}}
    const controller=new AbortController(),key=scopeKey(scope)
    let set=this.controllers.get(key);if(!set){set=new Set();this.controllers.set(key,set)}set.add(controller)
    this.operations.set(operationId,controller)
    try{return await withCancellation(controller.signal,()=>this.executeInner(op,args,scope,operationId,beforeDispatch,screenshotStage))}
    finally{this.operations.delete(operationId);set.delete(controller);if(!set.size)this.controllers.delete(key)}
  }
  private async executeInner(op: string, args: Record<string,unknown>, scope: CommandScope, operationId: string, beforeDispatch?:()=>void, screenshotStage?:(stage:ScreenshotStage)=>void): Promise<unknown> {
    let dispatched=false
    const begin=()=>{this.validateScope(scope);beforeDispatch?.();dispatched=true}
    await this.hooks; this.validateScope(scope)
    // The server lets a read-only token list tabs and read pages only; refuse anything else here too.
    if (scope.readOnly && op !== 'list_tabs' && op !== 'read_page') throw new RuntimeFault('scope_rejected','This session is read-only: it can only list tabs and read pages.',true)
    // Admission checks ownership only. Document/frame resolution belongs to the
    // operations that need it, never to Back/Forward, navigation or tab management.
    let target: Page | undefined
    if (typeof args.tabId === 'string') {
      this.assertAgentControl(args.tabId,op)
      const page=await this.claimPage(args.tabId,scope)
      await this.track(page);this.assertPageAvailable(page)
      this.sessions?.noteTabUse(args.tabId)
      target=page
    }
    if (op === 'session_end') { await this.endSession(scope); return { ended:true } }
    if (op === 'release_tab') {
      const tabId=String(args.tabId)
      begin()
      this.revocationEpoch++
      this.revokeOwnership(tabId); this.documents.set(tabId,(this.documents.get(tabId)??0)+1)
      // The tab is the user's now: a sign-in the runtime held there gets Chrome's own prompt (!799).
      this.engine.handHttpAuthToChrome('handed_off',tabId)
      for(const p of this.plugins)await p.onHandoff?.(tabId,scope)
      return {released:true,tabId}
    }
    const operationEpoch=this.epochs.get(scopeKey(scope))??0
    const plugin = this.plugins.find(p => p.operations.includes(op))
    if (plugin) {
      // A crashed tab refuses them before dispatch, as it refuses the browser operations.
      if (target) this.engine.assertCrashAllows(target,op,args)
      begin()
      if (op==='cancel_transfer' && args.eventId && args.tabId) return this.engine.execute('cancel_transfer',args,{operationId})
      return plugin.execute(op,args,scope)
    }
    if (!(BROWSER_OPERATIONS as readonly string[]).includes(op)) throw new Error('Unsupported operation')
    if (isBrowserSessionOperation(op)) {
      // Browser sessions belong to the browser, not to an agent session: any scope may create,
      // list or end them. Their refusals change nothing and say so (before dispatch).
      if (!this.sessions) throw new RuntimeFault('browser_sessions_unavailable', SESSIONS_UNAVAILABLE, true)
      begin()
      return this.sessions.execute(op, args)
    }
    if (op === 'list_tabs') {
      begin()
      const tabs = await this.engine.listTabs()
      await Promise.all(this.allPages().map(page=>this.track(page)))
      this.validateScope(scope)
      return { tabs: tabs.filter(t => !this.owners.has(t.tabId) || scopeKey(this.owners.get(t.tabId)!) === scopeKey(scope)) }
    }
    // open_tab in an isolated browser session: its Chrome starts first when it is not running.
    // A start that fails opens nothing; a started Chrome without tabs stops again when idle.
    let session: Awaited<ReturnType<BrowserSessionsAccess['contextFor']>> | undefined
    if (op === 'open_tab' && args.session !== undefined) {
      if (!this.sessions) throw new RuntimeFault('browser_sessions_unavailable', `${SESSIONS_UNAVAILABLE} Omit session to open the tab in the default session.`, true)
      session = await this.sessions.contextFor(args.session)
      this.validateScope(scope)
    }
    try {
      // A new tab is owned before its first navigation, so a download that
      // navigation starts belongs to this session. A scope that ended meanwhile
      // does not take ownership.
      const onTabOpened=(tabId:string)=>{if(!this.disconnected&&(this.epochs.get(scopeKey(scope))??0)===operationEpoch)this.owners.set(tabId,{...scope})}
      const { session: _session, ...tabArgs } = args
      // An HTTP sign-in with vault values (!799): the data plugin reads them for this caller only, once every check passed.
      const vault = op==='handle_dialog'&&typeof args.vaultId==='string'?this.plugins.find(p=>p.revealHttpAuth):undefined
      const revealHttpAuth = vault ? () => vault.revealHttpAuth!(scope,String(args.vaultId),args.names as {username:string;password:string}) : undefined
      const result = await this.engine.execute(op as BrowserAction,op==='open_tab'?tabArgs:args,{sessionId:scopeKey(scope),operationId,beforeDispatch:begin,screenshotStage,onTabOpened,openIn:session?.context,revealHttpAuth}) as any
      if (this.disconnected || (this.epochs.get(scopeKey(scope))??0)!==operationEpoch) throw new Error('Scope ended during execution; outcome uncertain')
      const target=op==='capabilities'&&typeof args.tabId==='string'?await this.targetCapabilities(args.tabId,scope):undefined
      if (this.disconnected || (this.epochs.get(scopeKey(scope))??0)!==operationEpoch) throw new Error('Scope ended during execution; outcome uncertain')
      if (op==='open_tab' && typeof result?.tab?.tabId==='string') this.owners.set(result.tab.tabId,{...scope})
      // What plugins add to browser_capabilities, such as profiling limits.
      return target?{...result,...target,...Object.assign({},...this.plugins.map(plugin=>plugin.describe?.()??{}))}:result
    } catch(error) {
      // Guards also run after dispatch and between batch steps. A failure after
      // dispatch must not turn a possibly executed mutation into a safe rejection.
      if(error instanceof RuntimeFault)throw new RuntimeFault(error.code,error.recovery,!dispatched&&error.beforeDispatch,error.details,error.definite)
      throw error
    } finally { session?.done() }
  }
  async endSession(scope: CommandScope) {
    const key=scopeKey(scope)
    this.ended.add(key); this.epochs.set(key,(this.epochs.get(key)??0)+1)
    for(const controller of this.controllers.get(key)??[])controller.abort(new Error('Runtime scope revoked'))
    this.revocationEpoch++
    for (const [id, owner] of this.owners) if (scopeKey(owner) === key) { this.revokeOwnership(id); this.engine.handHttpAuthToChrome('session_ended', id) }
    for (const [page, owner] of this.closedOwners) if (scopeKey(owner) === key) this.closedOwners.delete(page)
    for (const p of this.plugins) await p.onSessionEnd?.(scope)
    this.ended.delete(key)
  }
  async shutdown() {
    await this.disconnect()
    // Shutdown must not enumerate renderer targets: an infinite page script may
    // prevent CDP tab inspection and otherwise stop the owned Chrome close path.
    for (const tabId of this.documents.keys()) for (const p of this.plugins) await p.onTabClose?.(tabId)
    await this.hooks
    this.engine.closeUploads()
  }
  async disconnect() {
    this.disconnected = true; this.connectionEpoch++
    // Nobody can answer a held HTTP sign-in through the runtime now: Chrome shows its own prompt (!799).
    this.engine.handHttpAuthToChrome('runtime_disconnected')
    for(const controllers of this.controllers.values())for(const controller of controllers)controller.abort(new Error('Runtime disconnected'))
    await this.hooks
    for (const p of this.plugins) await p.onDisconnect?.()
    // Retain tab ownership across relay reconnect: losing the transport is not
    // permission for a different credential/session to claim existing tabs.
  }
  async reconnect(browserId: string) { for (const p of this.plugins) await p.onReconnect?.(); this.browserId = browserId; this.disconnected = false }
}
