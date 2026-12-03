import { createRequire } from "node:module";
import type { Page } from "playwright-core";

/**
 * Frames of documents restored from Chrome's back/forward cache (!794).
 *
 * Playwright 1.63 drops a main frame's child frames at every commit, a restore included, and Chrome
 * does not announce a restored document's frames again. Playwright then has no frame for them and
 * ignores the execution contexts Chrome announces for them again, so their content stays out of
 * reach until the page loads anew. Two more things go wrong with a restored document's cross-site
 * frames, whose targets Chrome attaches again just before the commit (not waiting for a debugger,
 * since they keep running): one attached under the main frame gets a frame that the commit removes
 * right away, leaving its session without one; one under a frame Playwright does not know is taken
 * for the page's main frame (frameAttached without a known parent), which breaks the whole page.
 *
 * This module has Playwright learn a restored document's frames through its own handlers, as it
 * learns the frames of a page it attaches to: after the restore commit it reads Chrome's frame tree
 * of each session (Page.getFrameTree), attaches the frames it does not know with their document
 * (FrameSession._onFrameAttached and _onFrameNavigated, initial) and gives them the execution
 * contexts Chrome announced for them, which each session keeps here while Chrome has them. A
 * cross-site frame's target attach waits until the main frame committed and the frame's parent is
 * known, then goes to Playwright as Chrome sent it, so Playwright sets the target's session up as
 * for any new frame. Anything unexpected leaves the frames as Playwright has them, which read_page
 * reports as unavailable (snapshot-outline.ts); a frame that does not get its contexts in time is
 * detached again rather than left in a state where reading it would wait.
 */

const requirePlaywright = createRequire(import.meta.url);
const SUPPORTED_PLAYWRIGHT_VERSION = "1.63.0";
/** Execution contexts kept per session, oldest dropped first: more than a page's frames use. */
const MAX_CONTEXTS = 500;
/** Rounds of reconciliation after a restore: one frame-tree level of cross-site nesting each. */
const MAX_ROUNDS = 5;
/** How long a reattached frame may take to have both execution contexts Playwright needs. */
const CONTEXTS_MS = 2_000;
/** How long a target attach waits for a main-frame commit before it goes to Playwright anyway. */
const ATTACH_HOLD_MS = 1_000;
/** How long a target attach whose parent frame stays unknown is held before its session is detached. */
const ATTACH_DROP_MS = 5_000;
/** Longest wait of settleRestoredFrames. */
const SETTLE_MS = 3_000;

type ContextPayload = { id: number; name?: string; auxData?: { frameId?: unknown; isDefault?: unknown } };
type FramePayload = { id: string; parentId?: string; url: string; urlFragment?: string; name?: string; loaderId: string };
type FrameTree = { frame?: FramePayload; childFrames?: FrameTree[] };
type AttachEvent = { sessionId?: unknown; waitingForDebugger?: unknown; targetInfo?: { targetId?: unknown; type?: unknown; parentFrameId?: unknown } };
type Listener = (params: any) => void;
type CRSession = {
  _sessionId: string;
  _closed?: boolean;
  on(event: string, listener: Listener): unknown;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
};
type ServerFrame = {
  _id: string;
  _url: string;
  seq: number;
  _currentDocument?: { documentId?: string };
  _contextData: Map<string, { context: unknown }>;
  _childFrames: Set<unknown>;
};
type FrameSession = {
  _client: CRSession;
  _targetId: string;
  _onFrameAttached(frameId: string, parentFrameId: string | null): void;
  _onFrameNavigated(frame: FramePayload, initial: boolean): void;
  _onExecutionContextCreated(context: ContextPayload): void;
  _onAttachedToTarget(event: AttachEvent): void;
};
type Internals = {
  page: { isClosed(): boolean };
  crPage: { _targetId: string; _mainFrameSession: FrameSession; _sessions: Map<string, unknown>; utilityWorldName: string };
  frames: { frame(id: string): ServerFrame | null; mainFrame(): ServerFrame | undefined; frameDetached(id: string): void };
};
/** A target attach held back from Playwright, with the session that heard it. */
type HeldAttach = { session: FrameSession; event: AttachEvent; parentId: string; timers: ReturnType<typeof setTimeout>[] };
/** The restored main-frame document being reconciled: Playwright's frame number for it and Chrome's loader ID. */
type Restore = { seq: number; loaderId: string };

const isFrameSession = (value: unknown): value is FrameSession => {
  const session = value as FrameSession | undefined;
  return (
    !!session &&
    typeof session._targetId === "string" &&
    typeof session._onFrameAttached === "function" &&
    typeof session._onFrameNavigated === "function" &&
    typeof session._onExecutionContextCreated === "function" &&
    typeof session._onAttachedToTarget === "function" &&
    typeof session._client?.on === "function" &&
    typeof session._client.send === "function" &&
    typeof session._client._sessionId === "string"
  );
};

/** Playwright's in-process Chromium page objects, when they have the shapes this module uses. */
function internalsOf(page: Page): Internals | undefined {
  try {
    if (requirePlaywright("playwright-core/package.json").version !== SUPPORTED_PLAYWRIGHT_VERSION) return undefined;
    const connection = (page as unknown as { _connection?: { toImpl?: (value: unknown) => unknown } })._connection;
    const server = typeof connection?.toImpl === "function" ? (connection.toImpl(page) as { delegate?: Internals["crPage"]; frameManager?: Internals["frames"]; isClosed?: unknown }) : undefined;
    const crPage = server?.delegate;
    const frames = server?.frameManager;
    if (!server || typeof server.isClosed !== "function" || !crPage || !frames) return undefined;
    if (!isFrameSession(crPage._mainFrameSession) || !(crPage._sessions instanceof Map) || typeof crPage._targetId !== "string" || typeof crPage.utilityWorldName !== "string")
      return undefined;
    if (typeof frames.frame !== "function" || typeof frames.mainFrame !== "function" || typeof frames.frameDetached !== "function") return undefined;
    const main = frames.mainFrame();
    if (!main || main._id !== crPage._targetId || typeof main.seq !== "number" || typeof main._url !== "string" || !(main._contextData instanceof Map) || !(main._childFrames instanceof Set))
      return undefined;
    return { page: server as Internals["page"], crPage, frames };
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Work in a listener on Playwright's sessions: it never throws into Playwright's event dispatch. */
const quietly = (work: () => void) => {
  try {
    work();
  } catch {
    // The frames stay as Playwright has them.
  }
};

class RestoredFrames {
  /** Execution contexts Chrome announced on each session and has not destroyed, by ID. */
  private readonly contexts = new WeakMap<FrameSession, Map<number, ContextPayload>>();
  private readonly held = new Map<string, HeldAttach>();
  /** Attaches this module handed to Playwright: never held again. */
  private readonly passed = new WeakSet<AttachEvent>();
  private restore?: Restore;
  /** Sessions whose frame tree was read for the current restore. */
  private synced = new WeakSet<FrameSession>();
  /** Frames attached for the current restore, which must get their contexts or go again. */
  private readonly attached = new Set<string>();
  private work: Promise<void> = Promise.resolve();

  constructor(private readonly internals: Internals) {
    const main = internals.crPage._mainFrameSession;
    this.follow(main);
    // Cross-site frames the tab already has: their own frames' targets attach through them.
    for (const session of internals.crPage._sessions.values()) if (isFrameSession(session)) this.follow(session);
    // After Playwright's own handler (registered first): its frame tree has the new document.
    main._client.on("Page.frameNavigated", (event: { frame?: FramePayload; type?: unknown }) =>
      quietly(() => {
        if (!event?.frame || event.frame.parentId) return;
        const frame = internals.frames.mainFrame();
        this.synced = new WeakSet();
        this.attached.clear();
        const committed = !!frame && frame._id === event.frame.id && frame._currentDocument?.documentId === event.frame.loaderId;
        this.restore = event.type === "BackForwardCacheRestore" && committed ? { seq: frame!.seq, loaderId: event.frame.loaderId } : undefined;
        this.schedule();
      }),
    );
  }

  /** Keep a session's execution contexts and hold its cross-site frames' attaches when they would go wrong. */
  private follow(session: FrameSession) {
    if (this.contexts.has(session)) return;
    const contexts = new Map<number, ContextPayload>();
    this.contexts.set(session, contexts);
    const client = session._client;
    client.on("Runtime.executionContextCreated", ({ context }: { context?: ContextPayload }) =>
      quietly(() => {
        if (typeof context?.id !== "number" || typeof context.auxData?.frameId !== "string") return;
        contexts.delete(context.id);
        contexts.set(context.id, context);
        if (contexts.size > MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!);
      }),
    );
    client.on("Runtime.executionContextDestroyed", ({ executionContextId }: { executionContextId?: number }) => quietly(() => contexts.delete(executionContextId!)));
    client.on("Runtime.executionContextsCleared", () => quietly(() => contexts.clear()));
    // Chrome detached a held target (it went away): nothing is left to hand over.
    client.on("Target.detachedFromTarget", ({ sessionId, targetId }: { sessionId?: unknown; targetId?: unknown }) =>
      quietly(() => {
        const held = typeof targetId === "string" ? this.held.get(targetId) : undefined;
        if (held && held.session === session && held.event.sessionId === sessionId) this.forget(targetId as string);
      }),
    );
    // Playwright's listener calls this._onAttachedToTarget(event), as does its own replay of attaches it buffered.
    const handle = session._onAttachedToTarget.bind(session);
    session._onAttachedToTarget = (event: AttachEvent) => {
      let held = false;
      quietly(() => (held = !this.passed.has(event) && this.hold(session, event)));
      if (held) return;
      handle(event);
      quietly(() => this.adopt(event));
    };
  }

  /**
   * Hold back the attach of a cross-site frame's target that Chrome sent without waiting for a
   * debugger (an existing frame, as a restored document's are) or under a parent frame Playwright
   * does not know (it would take the frame for the page's main frame).
   */
  private hold(session: FrameSession, event: AttachEvent): boolean {
    const info = event?.targetInfo;
    if (info?.type !== "iframe" || typeof info.targetId !== "string" || typeof event.sessionId !== "string") return false;
    const { frames } = this.internals;
    if (frames.frame(info.targetId)) return false;
    // Without a parent frame Playwright ignores the target: so it stays.
    const parentId = typeof info.parentFrameId === "string" ? info.parentFrameId : undefined;
    if (!parentId) return false;
    if (event.waitingForDebugger !== false && frames.frame(parentId)) return false;
    const targetId = info.targetId;
    // An earlier attach of the target still held belongs to a session Chrome replaced.
    if (this.held.get(targetId)?.event.sessionId !== event.sessionId) this.drop(targetId);
    else this.forget(targetId);
    const held: HeldAttach = { session, event, parentId, timers: [] };
    // No commit came: Playwright takes it once its frame is in its parent's document; else its session goes.
    held.timers.push(
      setTimeout(() => this.schedule(() => this.handOver(targetId)), ATTACH_HOLD_MS),
      setTimeout(() => this.drop(targetId), ATTACH_DROP_MS),
    );
    for (const timer of held.timers) timer.unref?.();
    this.held.set(targetId, held);
    // A restored document committed already: it may be this frame's.
    if (this.current()) this.schedule();
    return true;
  }

  /** Follow the session Playwright set up for a frame's target. */
  private adopt(event: AttachEvent) {
    const targetId = event?.targetInfo?.targetId;
    if (typeof targetId !== "string") return;
    const session = this.internals.crPage._sessions.get(targetId);
    if (isFrameSession(session) && session._client._sessionId === event.sessionId) this.follow(session);
  }

  private forget(targetId: string) {
    const held = this.held.get(targetId);
    if (!held) return;
    for (const timer of held.timers) clearTimeout(timer);
    this.held.delete(targetId);
  }

  /**
   * Give a held attach to Playwright once its parent frame is known and Chrome places the frame in
   * the document that parent shows now (not one left or still to come). True when it went.
   */
  private async handOver(targetId: string, restore?: Restore): Promise<boolean> {
    const held = this.held.get(targetId);
    if (!held || this.internals.page.isClosed()) return false;
    if (held.session._client._closed) {
      this.forget(targetId);
      return false;
    }
    const { frames } = this.internals;
    if (!frames.frame(held.parentId)) return false;
    const placed = await held.session._client.send("DOM.getFrameOwner", { frameId: targetId }).then(
      () => true,
      () => false,
    );
    if (!placed || this.held.get(targetId) !== held || (restore && !this.current(restore)) || !frames.frame(held.parentId) || frames.frame(targetId)) return false;
    this.forget(targetId);
    this.passed.add(held.event);
    held.session._onAttachedToTarget(held.event);
    if (this.current() && frames.frame(targetId)) this.attached.add(targetId);
    return true;
  }

  /** A held attach whose parent frame never became known: detach its target's session, which also lets a paused target run. */
  private drop(targetId: string) {
    const held = this.held.get(targetId);
    if (!held) return;
    this.forget(targetId);
    if (!held.session._client._closed) void held.session._client.send("Target.detachFromTarget", { sessionId: held.event.sessionId }).catch(() => undefined);
  }

  /** The restore being reconciled, while the page still shows that document. */
  private current(restore = this.restore): Restore | undefined {
    if (!restore || restore !== this.restore || this.internals.page.isClosed()) return undefined;
    const main = this.internals.frames.mainFrame();
    const shown = !!main && main._id === this.internals.crPage._targetId && main.seq === restore.seq && main._currentDocument?.documentId === restore.loaderId;
    return shown ? restore : undefined;
  }

  private schedule(task: () => Promise<unknown> = () => this.reconcile()) {
    this.work = this.work.then(task).then(
      () => undefined,
      () => undefined,
    );
  }

  /** Resolves when the restored frames are reconciled, or after `ms`. */
  async settled(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  private async reconcile() {
    const restore = this.current();
    if (!restore) {
      // Another document committed: held attaches whose frames it shows go to Playwright now.
      for (const targetId of [...this.held.keys()]) await this.handOver(targetId);
      return;
    }
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        let progress = false;
        for (const session of this.sessions()) {
          if (this.synced.has(session)) continue;
          this.synced.add(session);
          progress = (await this.attachFrames(session, restore)) || progress;
          if (!this.current(restore)) return;
        }
        for (const targetId of [...this.held.keys()]) {
          progress = (await this.handOver(targetId, restore)) || progress;
          if (!this.current(restore)) return;
        }
        if (!progress) break;
        await this.contextsReady(restore);
        if (!this.current(restore)) return;
      }
    } finally {
      if (this.current(restore)) this.detachWithoutContexts();
    }
  }

  /** The main frame's session and those of cross-site frames Playwright has a frame for. */
  private sessions(): FrameSession[] {
    const { crPage, frames } = this.internals;
    const sessions: FrameSession[] = [crPage._mainFrameSession];
    for (const session of crPage._sessions.values())
      if (session !== crPage._mainFrameSession && isFrameSession(session) && this.contexts.has(session) && frames.frame(session._targetId)) sessions.push(session);
    return sessions;
  }

  /** Attach the frames of a session's frame tree that Playwright does not know, as it does those of a page it attaches to. */
  private async attachFrames(session: FrameSession, restore: Restore): Promise<boolean> {
    const { crPage, frames } = this.internals;
    const { frameTree } = (await session._client.send("Page.getFrameTree")) as { frameTree?: FrameTree };
    if (!this.current(restore) || !frameTree?.frame || frameTree.frame.id !== session._targetId) return false;
    let progress = false;
    // A cross-site frame whose target Playwright set up after its document loaded (a restored one's)
    // has no document in Playwright: commit Chrome's, as Playwright does for the main frame of a page
    // it attaches to. That clears the frame's load states, so Chrome sends its lifecycle events again.
    const root = frames.frame(session._targetId);
    const commitRoot = session !== crPage._mainFrameSession && !!root && !root._url && root._childFrames.size === 0;
    if (commitRoot) session._onFrameNavigated(frameTree.frame, true);
    const visit = (node: FrameTree) => {
      for (const child of node.childFrames ?? []) {
        const frame = child.frame;
        if (!frame || typeof frame.id !== "string" || typeof frame.parentId !== "string") continue;
        if (!frames.frame(frame.id) && frames.frame(frame.parentId) && !crPage._sessions.has(frame.id)) {
          session._onFrameAttached(frame.id, frame.parentId);
          const attached = frames.frame(frame.id);
          if (!attached) continue;
          session._onFrameNavigated(frame, true);
          this.attached.add(frame.id);
          this.giveContexts(session, attached);
          progress = true;
        }
        if (frames.frame(frame.id)) visit(child);
      }
    };
    visit(frameTree);
    if (commitRoot) void session._client.send("Page.setLifecycleEventsEnabled", { enabled: true }).catch(() => undefined);
    return progress;
  }

  /** Hand Playwright the main and utility contexts Chrome announced for a frame before Playwright knew it. */
  private giveContexts(session: FrameSession, frame: ServerFrame) {
    for (const context of [...(this.contexts.get(session)?.values() ?? [])]) {
      if (context.auxData?.frameId !== frame._id) continue;
      const world = context.auxData?.isDefault === true ? "main" : context.name === this.internals.crPage.utilityWorldName ? "utility" : undefined;
      if (world && !frame._contextData.get(world)?.context) session._onExecutionContextCreated(context);
    }
  }

  private missingContexts(): string[] {
    const { frames } = this.internals;
    return [...this.attached].filter((id) => {
      const frame = frames.frame(id);
      return frame && (!frame._contextData.get("main")?.context || !frame._contextData.get("utility")?.context);
    });
  }

  private async contextsReady(restore: Restore) {
    const deadline = Date.now() + CONTEXTS_MS;
    while (this.current(restore) && this.missingContexts().length && Date.now() < deadline) await sleep(25);
  }

  /** A frame without both contexts would make reading it wait: it goes again, and reads report it unavailable. */
  private detachWithoutContexts() {
    for (const id of this.missingContexts()) {
      this.attached.delete(id);
      this.internals.frames.frameDetached(id);
    }
  }
}

const followed = new WeakMap<Page, RestoredFrames>();

/**
 * Follow a tab's documents restored from the back/forward cache, so Playwright learns their frames
 * (!794). Does nothing with another Playwright version or shape: their frames then stay unavailable.
 */
export function followRestoredFrames(page: Page): void {
  if (followed.has(page)) return;
  const internals = internalsOf(page);
  if (internals) followed.set(page, new RestoredFrames(internals));
}

/** Resolves once the frames of a restored document the tab shows are known to Playwright, or after at most `ms`. */
export async function settleRestoredFrames(page: Page, ms = SETTLE_MS): Promise<void> {
  await followed.get(page)?.settled(ms);
}
