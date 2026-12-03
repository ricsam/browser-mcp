import type { CDPSession, Frame, Page, Response } from "playwright-core";

/**
 * History entries that a frame's own navigation made (!796).
 *
 * A link followed inside an iframe (or a form, a script navigation or pushState there) adds a
 * joint session history entry with the page URL of the entry before: going back or forward to it
 * navigates that frame only. Playwright's page.goBack and page.goForward wait for the main frame,
 * so they ran into their timeout. Chrome's entries do not say which frame an entry is for (each
 * has the page's URL and transition type), so a traversal between two entries with the same page
 * URL is dispatched here, as Playwright dispatches one (Page.navigateToHistoryEntry), and ends with
 * whichever commits: the main frame (a page entry after all), or a child frame once Chrome's
 * current entry is the one gone to. A frame that neither Playwright nor the tab's session sees
 * (one of a restored page that stayed unavailable, !794) commits unseen: the current entry tells.
 */

export type EntryTraversal = { frame: "child" } | { frame: "main"; response: Response | null };

/** How often Chrome's current entry is read while waiting. */
const POLL_MS = 50;
/** How long Chrome's current entry may be the one gone to with no commit seen before it counts as an unseen frame's. */
const UNSEEN_COMMIT_MS = 300;
/** Longest wait for a frame's DOMContentLoaded after its commit: the traversal itself is done by then. */
const FRAME_LOADED_MS = 5_000;

/**
 * Go to the tab's history entry `entryId` and wait until a frame commits it. Rejects as
 * Playwright's goBack does: on timeout, close or crash, and when `expired` rejects (the action's
 * navigation deadline, which an open HTTP sign-in pauses, !838).
 */
export async function traverseToEntry(page: Page, cdp: CDPSession, entryId: number, timeoutMs: number, expired?: Promise<never>): Promise<EntryTraversal> {
  const deadline = Date.now() + timeoutMs;
  // The main frame's ID, to tell its same-document navigations from a frame's on the tab's session.
  const mainId = await cdp.send("Page.getFrameTree").then(
    ({ frameTree }) => frameTree.frame.id,
    () => undefined,
  );
  let mainSeen = false;
  let childSeen = false;
  let sameDocument = false;
  let childFrame: Frame | undefined;
  let response: Response | null = null;
  let reachedAt: number | undefined;
  let settle!: (value: "main" | "child" | Error) => void;
  const committed = new Promise<"main" | "child">((resolve, reject) => {
    let settled = false;
    settle = (value) => {
      if (settled) return;
      settled = true;
      stop();
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
  });
  const decide = () => {
    if (mainSeen) settle("main");
    else if (reachedAt !== undefined && (childSeen || Date.now() - reachedAt >= UNSEEN_COMMIT_MS)) settle("child");
  };
  const readEntry = () =>
    void cdp.send("Page.getNavigationHistory").then(
      ({ currentIndex, entries }) => {
        if (entries[currentIndex]?.id === entryId) reachedAt ??= Date.now();
        decide();
      },
      () => undefined,
    );
  const seen = (main: boolean) => {
    if (main) mainSeen = true;
    else childSeen = true;
    if (mainSeen) decide();
    else readEntry();
  };
  // Playwright's frames, cross-site ones included.
  const onFrameNavigated = (frame: Frame) => {
    if (frame !== page.mainFrame()) childFrame = frame;
    seen(frame === page.mainFrame());
  };
  const onResponse = (candidate: Response) => {
    if (candidate.frame() === page.mainFrame() && candidate.request().isNavigationRequest()) response = candidate;
  };
  const onClose = () => settle(new Error("Target page, context or browser has been closed"));
  const onCrash = () => settle(new Error("Target crashed"));
  // The tab's session sees its renderer's frames, also ones Playwright does not know.
  const onCommit = ({ frame }: { frame: { parentId?: string } }) => seen(!frame.parentId);
  const onWithinDocument = ({ frameId }: { frameId: string }) => {
    if (mainId === undefined) return;
    if (frameId !== mainId) sameDocument = true;
    seen(frameId === mainId);
  };
  page.on("framenavigated", onFrameNavigated);
  page.on("response", onResponse);
  page.on("close", onClose);
  page.on("crash", onCrash);
  cdp.on("Page.frameNavigated", onCommit);
  cdp.on("Page.navigatedWithinDocument", onWithinDocument);
  const poll = setInterval(readEntry, POLL_MS);
  const timer = setTimeout(() => settle(new Error(`Timeout ${timeoutMs}ms exceeded waiting for the history entry to commit.`)), Math.max(1, deadline - Date.now()));
  expired?.catch((error: unknown) => settle(error instanceof Error ? error : new Error(String(error))));
  function stop() {
    clearInterval(poll);
    clearTimeout(timer);
    page.off("framenavigated", onFrameNavigated);
    page.off("response", onResponse);
    page.off("close", onClose);
    page.off("crash", onCrash);
    cdp.off("Page.frameNavigated", onCommit);
    cdp.off("Page.navigatedWithinDocument", onWithinDocument);
  }
  await cdp.send("Page.navigateToHistoryEntry", { entryId }).catch((error: unknown) => settle(error instanceof Error ? error : new Error(String(error))));
  if ((await committed) === "main") return { frame: "main", response };
  // A frame's new document: its DOMContentLoaded too, as for the page (a same-document entry has it already).
  if (childFrame && !sameDocument && !childFrame.isDetached())
    await childFrame.waitForLoadState("domcontentloaded", { timeout: Math.max(1, Math.min(FRAME_LOADED_MS, deadline - Date.now())) }).catch(() => undefined);
  return { frame: "child" };
}
