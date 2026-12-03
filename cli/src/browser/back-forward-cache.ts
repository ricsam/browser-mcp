import type { CDPSession, Page } from "playwright-core";

/**
 * Chrome's back/forward cache (!783).
 *
 * Chrome keeps a page that history leaves and shows it again, as it was left, when history
 * returns to it. The CLI's dedicated Chrome keeps that cache on, as a person's browser does;
 * Playwright's own launches turn it off. A restored document fired DOMContentLoaded before it was
 * cached, nearly always load too, and Chrome fires neither again. Playwright 1.63 takes the
 * restore for a new document: it forgets that document's load states and waits for them in vain,
 * so page.goBack and page.goForward, waitForLoadState and waitForURL run into their timeout, also
 * for a same-document navigation inside the restored document later.
 *
 * The tab's long-lived session (BrowserPageEvents) hears how each main-frame document commits:
 * Page.frameNavigated has type BackForwardCacheRestore for a restore. A restored document keeps
 * its loader ID, so the DOMContentLoaded and load events the session heard before it was cached
 * still count; a restored document the session never heard load (it was cached before the session
 * attached) counts as loaded. The waits below take a restored document's load states from there.
 * Every other document waits for Playwright, as before.
 *
 * The same record tells which document the tab shows (shownDocument): summary observations compare
 * an outline only with an earlier outline of that document (!800).
 *
 * It also follows the main frame's navigation to another document from its start until it commits
 * or stops (pendingNavigation, !845). Meanwhile Chrome answers no script evaluation, accessibility
 * or DOM read in the page the tab still shows: they wait for that commit, while screenshots' pixels
 * and raw input still reach the page.
 */

export type LoadState = "domcontentloaded" | "load" | "networkidle";
type Reached = { domcontentloaded: boolean; load: boolean };
type MainDocument = { frameId: string; loaderId: string; url: string; restored: boolean; committedAt: number };
/** A navigation of the main frame to another document that started and has not committed or stopped. */
export type PendingNavigation = { url: string; since: number };
/** Chrome's navigationType of a navigation to another document (Page.frameStartedNavigating). */
const OTHER_DOCUMENT = new Set(["differentDocument", "historyDifferentDocument", "reload", "reloadBypassingCache", "restore", "restoreWithPost"]);

/** Documents whose load events are remembered, by loader ID: more than Chrome caches for a tab. */
const REMEMBERED_DOCUMENTS = 32;
/**
 * Longest wait for the tab's session to hear a commit that Playwright reported: Chrome sends it to
 * each session, and the two can arrive in either order, a few milliseconds apart.
 */
const COMMIT_HEARD_MS = 1_000;

/** A tab's main-frame documents, as its long-lived session hears them. */
class MainFrameDocuments {
  /** Main-frame commits heard: new documents and same-document navigations alike. */
  commits = 0;
  /** The main frame's navigation to another document that has not committed or stopped yet (!845). */
  pending?: PendingNavigation;
  private current?: MainDocument;
  /** The main frame's ID, which is the tab's target ID, also across renderer processes. */
  private mainFrameId?: string;
  private readonly reached = new Map<string, Reached>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly cdp: CDPSession) {
    // The browser process answers this one, also while a navigation holds the renderer.
    void cdp
      .send("Target.getTargetInfo")
      .then(({ targetInfo }) => {
        this.mainFrameId ??= targetInfo.targetId;
      })
      .catch(() => undefined);
    cdp.on("Page.frameStartedNavigating", ({ frameId, url, navigationType }) => {
      if (frameId === this.mainFrameId && OTHER_DOCUMENT.has(navigationType)) this.pending = { url, since: Date.now() };
    });
    // The navigation ended without a document: a 204 or 205 answer, a download, a stop, a failure Chrome shows no page for.
    cdp.on("Page.frameStoppedLoading", ({ frameId }) => {
      if (frameId === this.mainFrameId) this.pending = undefined;
    });
    cdp.on("Page.frameNavigated", ({ frame, type }) => {
      if (frame.parentId) return;
      this.mainFrameId = frame.id;
      this.pending = undefined;
      const restored = type === "BackForwardCacheRestore";
      // Playwright's frame URL: the fragment included.
      this.current = { frameId: frame.id, loaderId: frame.loaderId, url: frame.url + (frame.urlFragment ?? ""), restored, committedAt: ++this.commits };
      const known = this.reached.get(frame.loaderId);
      this.reached.delete(frame.loaderId);
      this.reached.set(frame.loaderId, restored ? (known ?? { domcontentloaded: true, load: true }) : { domcontentloaded: false, load: false });
      if (this.reached.size > REMEMBERED_DOCUMENTS) this.reached.delete(this.reached.keys().next().value!);
      this.changed();
    });
    cdp.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
      if (!this.current || frameId !== this.current.frameId) return;
      this.current = { ...this.current, url };
      this.commits++;
      this.changed();
    });
    // Chrome sends both for the main frame only, after its commit: they belong to the current document.
    cdp.on("Page.domContentEventFired", () => this.heard("domcontentloaded"));
    cdp.on("Page.loadEventFired", () => this.heard("load"));
  }

  private heard(state: "domcontentloaded" | "load") {
    const reached = this.current && this.reached.get(this.current.loaderId);
    if (!reached || reached[state]) return;
    reached[state] = true;
    this.changed();
  }

  private changed() {
    for (const listener of [...this.listeners]) listener();
  }

  /** Calls listener whenever the session hears a commit or a load event; returns its removal. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves once a commit after `since` was heard, or after `ms`. */
  heardAfter(since: number, ms: number): Promise<void> {
    if (this.commits > since) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(done, ms);
      const stop = this.onChange(() => {
        if (this.commits > since) done();
      });
    });
  }

  /**
   * The restored document the page shows: the session's current document, restored from the
   * cache, at the page's URL (so neither a document the session has not heard of yet nor one
   * Playwright has left). With `since`, a commit after it must have been heard: the restore
   * itself, or a same-document navigation inside the restored document.
   */
  private restoredShown(page: Page, since?: number): MainDocument | undefined {
    const document = this.current;
    if (!document?.restored || document.url !== page.url()) return undefined;
    if (since !== undefined && this.commits <= since) return undefined;
    return document;
  }

  /** The page shows a document restored from the cache, whenever that was. */
  showsRestored(page: Page): boolean {
    return !!this.restoredShown(page);
  }

  /** The page shows a restored document that reached `state`. */
  restoredAt(page: Page, state: "domcontentloaded" | "load", since?: number): boolean {
    const document = this.restoredShown(page, since);
    return !!document && this.reached.get(document.loaderId)?.[state] === true;
  }

  /** The page shows a document that a commit heard after `since` restored from the cache. */
  restoredSince(page: Page, since: number): boolean {
    const document = this.restoredShown(page, since);
    return !!document && document.committedAt > since;
  }

  /**
   * The document Chrome shows in the main frame, as a key: its commit number (0 for the document
   * the session found when it attached) and its loader ID. Chrome answers Page.getFrameTree on this
   * session after the commits it sent the session before, so the key is that of the document shown
   * when Chrome answered. Undefined when the session's record disagrees with Chrome's frame tree.
   */
  async shown(): Promise<string | undefined> {
    const { frameTree } = await this.cdp.send("Page.getFrameTree");
    const loaderId = frameTree?.frame?.loaderId;
    const document = this.current;
    if (typeof loaderId !== "string" || (document && document.loaderId !== loaderId)) return undefined;
    return `${document?.committedAt ?? 0}:${loaderId}`;
  }
}

const followed = new WeakMap<Page, MainFrameDocuments>();

/** Follow a tab's main-frame documents on its long-lived session (BrowserPageEvents). */
export function followDocuments(page: Page, cdp: CDPSession): void {
  const documents = new MainFrameDocuments(cdp);
  followed.set(page, documents);
  // A closed session hears nothing more: Playwright's waits alone then, as before.
  cdp.on("close", () => {
    if (followed.get(page) === documents) followed.delete(page);
  });
}

/** The tab's main-frame commits heard so far. Take it before dispatching a navigation and pass it as `since`. */
export function commitsHeard(page: Page): number | undefined {
  return followed.get(page)?.commits;
}

/**
 * The main frame's navigation to another document that started and has neither committed nor
 * stopped (!845), as the tab's session heard it; undefined when there is none or the tab's session
 * is not followed.
 */
export function pendingNavigation(page: Page): PendingNavigation | undefined {
  return followed.get(page)?.pending;
}

/**
 * Whether the page shows a document that a commit heard after `since` restored from the
 * back/forward cache; undefined when the tab's session is not followed.
 */
export function restoredFromCache(page: Page, since: number | undefined): boolean | undefined {
  const documents = followed.get(page);
  return documents && since !== undefined ? documents.restoredSince(page, since) : undefined;
}

/**
 * Whether the page shows a document restored from the back/forward cache. Playwright 1.63 drops
 * the frames of the main frame's document when it commits and does not learn a restored
 * document's own frames by itself (Chrome does not announce them again): restored-frames.ts has
 * it learn them (!794), and a frame it could not stays out of reach until the page loads again (!791).
 */
export function showsRestoredDocument(page: Page): boolean {
  return followed.get(page)?.showsRestored(page) ?? false;
}

/**
 * The main-frame document the tab shows, as a key that changes with every document the main frame
 * commits (a navigation, a reload, a restore from the back/forward cache, after which refs are new
 * too) and stays the same across same-document navigations (pushState, fragments). Undefined when
 * the tab's session is not followed or cannot tell; rejects when Chrome does not answer.
 */
export async function shownDocument(page: Page): Promise<string | undefined> {
  return await followed.get(page)?.shown();
}

/**
 * page.waitForLoadState for the main frame that also ends for a document restored from the
 * back/forward cache, once it reached `state`. With `since` (commitsHeard before the navigation
 * was dispatched), only a restore heard after it counts, and the wait first lets the tab's
 * session hear the commit Playwright saw. Rejects as Playwright's wait does: on timeout, close
 * or crash.
 */
export async function waitForLoadState(page: Page, state: LoadState, timeoutMs: number, since?: number): Promise<void> {
  const documents = followed.get(page);
  // Playwright tracks network idleness itself, also in a restored document.
  if (!documents || state === "networkidle") return await page.waitForLoadState(state, { timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  if (since !== undefined) await documents.heardAfter(since, Math.min(COMMIT_HEARD_MS, timeoutMs));
  if (documents.restoredAt(page, state, since)) return;
  let stop = () => {};
  const restored = new Promise<void>((resolve) => {
    const check = () => {
      if (documents.restoredAt(page, state, since)) resolve();
    };
    // Also when Playwright's page reaches the restored document's URL after the session heard it.
    const off = documents.onChange(check);
    page.on("framenavigated", check);
    stop = () => {
      off();
      page.off("framenavigated", check);
    };
  });
  const loaded = page.waitForLoadState(state, { timeout: Math.max(1, deadline - Date.now()) });
  // When a restore ends this wait first, Playwright's runs on until its own timeout.
  loaded.catch(() => undefined);
  try {
    await Promise.race([loaded, restored]);
  } finally {
    stop();
  }
}
