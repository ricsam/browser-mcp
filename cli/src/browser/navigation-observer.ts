import type { Frame, Page } from "playwright-core";
import type { NavigationExpectation } from "./browser-wait-input";
import { commitsHeard, waitForLoadState } from "./back-forward-cache";
import { DIALOG_WAIT_MS, type BrowserPageEvents } from "./browser-events";

// URL globs for composed actions support * within a path segment and ** across
// segments. Other characters are literal, including query-string punctuation.
export function navigationUrlMatches(pattern: string | undefined, url: string): boolean {
  if (!pattern) return true;
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`).test(url);
}

/** Arm before dispatch, including for reloads and same-document navigation.
 * The observation never rejects: failure to observe is not failure to dispatch.
 * With the tab's `events`, `timeoutMs` does not run while a dialog holds the tab (an HTTP sign-in
 * or a JavaScript dialog), as an action's navigation deadline does not (!838, !841): a navigation
 * still held DIALOG_WAIT_MS later ends the observation with code dialog_unanswered. */
export function observeNavigation(page: Page, input: NavigationExpectation, events?: Pick<BrowserPageEvents, "navigationDeadline">) {
  const started = Date.now();
  const deadline = events?.navigationDeadline(input.timeoutMs);
  // The longest the observation lasts: timeoutMs, and while a dialog holds the tab, its bound.
  const bound = started + input.timeoutMs + (deadline ? DIALOG_WAIT_MS : 0);
  // A document restored from the back/forward cache after this point is loaded at its commit (!783).
  const since = commitsHeard(page);
  let settled = false;
  let resolve!: (value: { matched: boolean; url: string; elapsedMs: number; waitUntil: string; code?: string; error?: string }) => void;
  const result = new Promise<Parameters<typeof resolve>[0]>((done) => {
    resolve = done;
  });
  const finish = (matched: boolean, code?: string, error?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    deadline?.stop();
    page.off("framenavigated", onNavigation);
    page.off("close", onClose);
    page.off("crash", onClose);
    resolve({ matched, url: page.url(), elapsedMs: Date.now() - started, waitUntil: input.waitUntil, ...(code ? { code, error } : {}) });
  };
  const onClose = () =>
    finish(false, "navigation_tab_closed", "The tab closed before navigation was observed. Inspect tabs before another action.");
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame() || !navigationUrlMatches(input.url, frame.url())) return;
    if (input.waitUntil === "commit") {
      finish(true);
      return;
    }
    void waitForLoadState(page, input.waitUntil, Math.max(1, bound - Date.now()), since).then(
      () => {
        if (navigationUrlMatches(input.url, page.url())) finish(true);
      },
      () => undefined,
    );
  };
  const timedOut = () =>
    finish(
      false,
      "navigation_timeout",
      "Input was dispatched, but the expected navigation was not observed before the deadline. Inspect the page; do not repeat the action solely because this wait timed out.",
    );
  deadline?.expired.catch(timedOut);
  const timer = setTimeout(
    () =>
      deadline?.held()
        ? finish(
            false,
            "dialog_unanswered",
            "Input was dispatched, but a dialog that nobody answered still holds the expected navigation. Read browser_events for the dialog and answer or dismiss it; do not repeat the action.",
          )
        : timedOut(),
    bound - started,
  );
  page.on("framenavigated", onNavigation);
  page.on("close", onClose);
  page.on("crash", onClose);
  return { result, dispose: () => finish(false, "navigation_observation_cancelled", "Navigation observation ended.") };
}
