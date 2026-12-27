import { RuntimeFault } from "../runtime/failures";

/**
 * How a crash limits a tab (BrowserPageEvents.crash()). Once Playwright reports a crash of a page,
 * it keeps the page crashed for good, also after Chrome reloads the tab; and Chrome holds commands
 * to a crashed renderer until a reload.
 * - "renderer": the tab's renderer crashed and Chrome has not reloaded the tab ("Aw, Snap!").
 *   Nothing in the page answers.
 * - "reloaded": Chrome reloaded the tab since. Its page works in Chrome, and raw CDP reads of it
 *   (screenshots) work again, but Playwright's calls in it keep failing.
 * - "frame": only an out-of-process (cross-site) frame's renderer crashed. Playwright reports that
 *   as a crash of the page too and refuses navigation in it for good; its other calls keep working,
 *   except outlines while the crashed frame remains.
 */
export type TabCrash = "renderer" | "reloaded" | "frame";

/** What still works in a crashed tab, and how to continue: tab lists and tab_crashed refusals carry it. */
export const TAB_CRASH_RECOVERY: Readonly<Record<TabCrash, string>> = {
  renderer:
    'The tab\'s renderer crashed: Chrome shows its "Aw, Snap!" page and nothing in the page can run. Automation cannot resume in a tab whose renderer crashed, not even after a reload. To continue, open the page in a new tab with browser_open_tab (browser_list_tabs shows its URL), and do not repeat an action that may have caused the crash as it was. In this tab, browser_history {direction: "reload"} reloads the page in place as the user would, after which screenshots work again, and browser_close_tab closes it; ask the user before closing a tab you did not open.',
  reloaded:
    'The tab\'s renderer crashed earlier and Chrome has reloaded the page since, but automation cannot resume in a tab whose renderer crashed. Only browser_screenshot (of the page, not of one element), browser_history {direction: "reload"}, browser_events, browser_diagnostics, browser_handle_dialog, browser_cancel_transfer and browser_close_tab work in it. To continue, open the page in a new tab with browser_open_tab (browser_list_tabs shows its URL), and close this tab with browser_close_tab when it is no longer needed; ask the user before closing a tab you did not open.',
  frame:
    'A cross-site frame in this tab crashed. The page itself keeps working, but navigation cannot resume in this tab: browser_navigate and browser_history back and forward are refused, and browser_read_page fails while the crashed frame remains. browser_history {direction: "reload"} reloads the page in place and restores the frame. To go to another page, open it in a new tab with browser_open_tab.',
};

/** Operations a crashed tab runs whatever the crash: none of them needs Playwright's page (closing goes through the browser). */
const CRASH_SAFE_OPERATIONS = new Set(["close_tab", "events", "diagnostics", "handle_dialog", "cancel_transfer", "upload_abort"]);

/** Whether a tab with this crash can run an operation. The others are refused before dispatch (tabCrashed). */
export function crashAllows(crash: TabCrash, action: string, input: Record<string, unknown>): boolean {
  if (CRASH_SAFE_OPERATIONS.has(action)) return true;
  // A recording's stop and status read what the runtime holds; a stop's collection fails on its own if Chrome cannot deliver it.
  if (action === "profile") return input.mode === "stop" || input.mode === "status";
  // A reload goes over a fresh CDP session, as the user reloads the tab (BrowserRuntime.reloadCrashed).
  if (action === "history") return input.direction === "reload";
  // Playwright refuses navigation in a page it saw crash; its other calls work while the tab's own renderer does.
  if (crash === "frame") return action !== "navigate";
  // Screenshots read the page over raw CDP, which works again once Chrome has reloaded the tab. An
  // element screenshot (ref or selector, !735) finds its element through Playwright's page, so not.
  return crash === "reloaded" && action === "screenshot" && input.ref === undefined && input.selector === undefined;
}

/** The definite refusal of an operation that a crashed tab cannot run: nothing was dispatched, so it is retry-safe. */
export function tabCrashed(crash: TabCrash): RuntimeFault {
  return new RuntimeFault("tab_crashed", TAB_CRASH_RECOVERY[crash], true, { crashed: crash });
}
