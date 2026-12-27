import type { Page, Frame, ElementHandle, Download, BrowserContext } from 'playwright-core'
import type { DownloadGuard } from '../browser/download-guard'
import type { BrowserSessionLabel, BrowserSessionOperation } from '../../../shared/browser-sessions'
/** Who a command runs for. readOnly: a read-only MCP token's session, which may only list tabs and read pages and owns no tab. */
export type CommandScope = { browserId: string; tokenId: string; sessionKey: string; instanceId: string; readOnly?: boolean }
/**
 * Who a page download belongs to: the session that owned its tab when the download
 * began, or every session of this runtime when the tab had no owner (a user tab).
 */
export type DownloadOwner = { kind: 'session'; scope: CommandScope } | { kind: 'user' }
/**
 * A frame of a tab, bound to what it showed when it was resolved (!824). `document` is an opaque key
 * of that: documentCurrent tells whether a frame of the tab still shows it, and assertCurrent refuses
 * once it ended (that frame navigated or went away, or the main frame navigated), the scope or its
 * ownership of the tab changed, or the tab closed. Other frames' navigations leave it current.
 * resolveTarget's key ends with any navigation of the frame, also a same-document one
 * (history.pushState, a fragment change); resolveUploadTarget's only with a new document in the
 * input's frame, since the input and the page's File objects stay across same-document navigations
 * (!832). `generation` counts that frame's navigations before it was resolved.
 */
export type RuntimeTarget = { page: Page; frame: Frame; tabId: string; document: string; generation: number; assertCurrent(): void }
export interface RuntimeAccess {
  resolveTarget(tabId: string, scope: CommandScope, frames?: string[]): Promise<RuntimeTarget>
  /** The frame that still shows `document` (a target's key) of the tab, claimed for `scope`; throws when it ended. */
  resolveDocument(tabId: string, scope: CommandScope, document: string): Promise<RuntimeTarget>
  /** Whether a frame of the tab still shows `document` (a target's key). */
  documentCurrent(tabId: string, document: string): boolean
  /** The file input's target, bound to the input's own document, which same-document navigations keep. */
  resolveUploadTarget(tabId: string, args: Record<string, unknown>, scope: CommandScope): Promise<RuntimeTarget & { element: ElementHandle; release(): Promise<void> }>
  suppressDiagnostics<T>(tabId: string, work: () => Promise<T>): Promise<T>
  /** Records `operation` as the tab's pageState.lastAction: call it once work that can change the page was dispatched to it, also when that work then fails. */
  noteAction(tabId: string, operation: string): void
  /**
   * The tab's page, claimed for `scope`, for work that does not read the page's document through
   * Playwright (a recording over a CDP session of its own): unlike resolveTarget it also answers
   * while the main frame loads another page.
   */
  tabPage(tabId: string, scope: CommandScope): Promise<Page>
}
export interface RuntimePlugin {
  operations: readonly string[]
  execute(op: string, args: Record<string, unknown>, scope: CommandScope): Promise<unknown>
  /** What the plugin adds to browser_capabilities' result, such as its limits. */
  describe?(): Record<string, unknown>
  onDisconnect?(): void | Promise<void>
  onReconnect?(): void | Promise<void>
  /** A frame of the tab navigated or was removed: what is bound to a document that ended (documentCurrent) ends too. */
  onNavigation?(tabId: string): void | Promise<void>
  onTabClose?(tabId: string): void | Promise<void>
  onHandoff?(tabId: string, scope: CommandScope): void | Promise<void>
  onSessionEnd?(scope: CommandScope): void | Promise<void>
  /**
   * `spool` is the download guard of the Chrome the download came from, when that is an isolated
   * browser session's Chrome; omitted for the default session's, the plugin's own.
   */
  onDownload?(download: Download, tabId: string, owner: DownloadOwner, downloadId?: string, spool?: DownloadGuard): Promise<Record<string, unknown>>
  /** Called synchronously when a page download event arrives, before admission. */
  observeDownload?(download: Download, spool?: DownloadGuard): void
  /** Cancels and removes the browser file of a download the runtime refused to admit. */
  discardDownload?(download: Download, spool?: DownloadGuard): Promise<void>
  /** An isolated browser session's Chrome started: follow its download spool until the returned function is called. */
  onDownloadSpool?(spool: DownloadGuard): () => void
  /**
   * An HTTP sign-in (!799): the username and password values `names` name in this scope's vault
   * `vaultId`, for one Fetch.continueWithAuth call. Throws when the vault or a name is not available
   * to this scope. The values never leave the runtime.
   */
  revealHttpAuth?(scope: CommandScope, vaultId: string, names: { username: string; password: string }): Promise<{ username: string; password: string }>
}
/** Isolated browser sessions (browser/browser-sessions.ts), as the runtime uses them. */
export interface BrowserSessionsAccess {
  execute(op: BrowserSessionOperation, args: Record<string, unknown>): Promise<unknown>
  /**
   * The context to open a tab in, its Chrome started when needed. `done` must be called once the
   * tab is open (or failed): until then the session is not stopped for being idle. Refusals are
   * RuntimeFaults before dispatch.
   */
  contextFor(reference: unknown): Promise<{ context: BrowserContext; browserSession: BrowserSessionLabel; done(): void }>
  /** Throws RuntimeFault browser_session_ended for a tab of an ended browser session. */
  assertTabAvailable(tabId: string): void
  /** An action addressed this tab: its browser session was used now. */
  noteTabUse(tabId: string): void
}
