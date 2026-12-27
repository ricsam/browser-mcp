import { screenshotPoint, staleScreenshot, type ScreenshotState, type ScreenshotTransform } from "./screenshot-coordinates";
import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, CDPSession, Download, ElementHandle, Frame, Locator, Page, WebError } from "playwright-core";
import { preflightBrowserInput, parseViewportInput, type BrowserViewport } from "./browser-input";
import { BrowserUploadStore } from "./upload-store";
import { parseUploadTarget, uploadRefusal } from "./upload-input";
import { passwordSafeAriaSnapshot, passwordSafeMatches, isGoneFrameRef, type CapturedMatch, type MatchesDocument } from "./password-safe-snapshot";
import { parseSnapshotInput, snapshotSelector, type SnapshotTarget } from "./snapshot-input";
import { renderSnapshot } from "./snapshot-outline";
import { openBackgroundTab, createMinimizedWindow } from "./open-tab";
import { parseNavigationExpectation, parseWaitInput } from "./browser-wait-input";
import { waitForBrowserCondition } from "./browser-waits";
import { observeNavigation } from "./navigation-observer";
import { commitsHeard, restoredFromCache, showsRestoredDocument, shownDocument, waitForLoadState } from "./back-forward-cache";
import { traverseToEntry } from "./frame-history";
import { followRestoredFrames } from "./restored-frames";
import { correctCrossSiteFramePositions } from "./frame-position";
import { FrameTarget, dragOnTarget, frameChain, framePath, modifierBits, revealFrames, type FramePath, type Modifier } from "./frame-input";
import { BROWSER_RECOVERY, observedActions, parseObservation } from "./browser-control-input";
import { BrowserPageEvents, DIALOG_WAIT_MS, FRAME_DOCUMENT_SETTLE_MS, type NavigationDeadlineHandle } from "./browser-events";
import { HTTP_AUTH_RECOVERY, type HttpAuthCredentials } from "./http-auth";
import { PASSKEY_PROMPT_RECOVERY } from "./passkey-guard";
import { BrowserWebMCP } from "./browser-webmcp";
import { clipboard, drag, exportDocument, inspectElement, present, selectText } from "./browser-controls";
import { withFramesDrawn } from "./background-frames";
import { BrowserTabState, type TabState } from "./browser-tab-state";
import { crashAllows, TAB_CRASH_RECOVERY, tabCrashed, type TabCrash } from "./tab-crash";
import { PAGE_EFFECT_OPERATIONS, pageState, type DocumentState, type RecordedAction } from "./page-state";
import { captureScreenshot, deliveryScale, DOCUMENT_STATE_EXPRESSION, evaluateIsolated, fontsReadyExpression, ObservationError, readDocumentSize, readViewportGeometry, type CaptureFormat, type CaptureRegion, type CaptureScale } from "./screenshot-capture";
import { failureFor, notDispatchedFault, openedTabFault, READ_SCRIPT_RECOVERY, RuntimeFault, type ScreenshotStage } from '../runtime/failures';
import { MAX_BLOB_BYTES, MAX_IMAGE_BASE64_BYTES, MAX_IMAGE_DIMENSION, MAX_SCREENSHOT_FILE_DIMENSION } from "../../../shared/protocol";
import { screenshotDelivery } from "../../../shared/screenshot-input";
import { DEFAULT_BROWSER_SESSION, type BrowserSessionLabel } from '../../../shared/browser-sessions';
import { REF_FORMAT_PROBLEM, REF_PATTERN, refSelector } from "../../../shared/browser-refs";
import {
  focusedElementInPage,
  focusedView,
  focusWithin,
  inputKind,
  NAME_CHARS,
  pointerProblem,
  probePointer,
  standInState,
  type FocusedElement,
  type InputKind,
  type Point,
  type PointerProbe,
  type StandIn,
} from "./browser-target";

const MAX_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
const MAX_RUN_JS_RESULT_BYTES = 1024 * 1024;
const MAX_RUN_JS_ARTIFACT_BYTES = 20 * 1024 * 1024;
const MAX_RUN_JS_ARTIFACT_COUNT = 32;
const REF_ACTION_TIMEOUT_MS = 5_000;
/**
 * A click that was made while the page it opens was still loading when the click's wait for it
 * ended (!842): the result says so, and how to wait for that page, instead of failing the click.
 */
const NAVIGATION_LOADING = {
  navigationLoading: true,
  note: "The click was made, and the page it opens was still loading when the click's five-second wait for it ended. Wait for that page with browser_wait_for, then read it with browser_read_page; do not repeat the click.",
} as const;
/** How long an action waits for its target to match a visible element (!734). */
const TARGET_WAIT_MS = 5_000;
/** Candidates a refused target lists. */
const MAX_TARGET_CANDIDATES = 10;
const NAVIGATION_TIMEOUT_MS = 20_000;
const READ_PAGE_TIMEOUT_MS = 10_000;
/**
 * Operations whose mouse, keyboard or wheel input Chrome drops while a passkey prompt is open
 * (passkey-guard.ts). They are refused before dispatch instead of reporting success for input
 * that never arrived. Observations, scripts and navigation keep working.
 */
const PASSKEY_BLOCKED_OPERATIONS = new Set([
  "mouse_click", "move_mouse", "hover", "drag", "scroll", "keyboard", "keyboard_type", "form_input", "select_text", "edit_text",
]);
const SCREENSHOT_TIMEOUT_MS = 15_000;
// Bounded in-page wait for pending web fonts before capture; never an open-ended hang.
const SCREENSHOT_FONT_WAIT_MS = 1_000;
const MAX_FULL_PAGE_HEIGHT = 4_000;
const MAX_FULL_PAGE_WIDTH = 4_096;
// Viewport and full-page captures are JPEG, which keeps large and photographic
// pages well inside the 5 MiB image bound; crops, for reading detail, stay PNG.
const SCREENSHOT_JPEG: CaptureFormat = { format: "jpeg", quality: 85 };
const SCREENSHOT_PNG: CaptureFormat = { format: "png" };
const COORDINATE_SPACE =
  "width and height are this image's pixels, scale its pixels per CSS pixel. Pass points read from the image with its screenshotId: they are mapped to viewport CSS pixels. Actions without screenshotId and cursorX/cursorY use viewport CSS pixels; screenshotTransform originX/originY and cssWidth/cssHeight are document CSS pixels.";
// Element screenshots and screenshot files (!735). Recovery texts are constant.
const SCREENSHOT_SELECTOR_RECOVERY =
  "Pass a ref from browser_read_page instead (refs also reach elements in frames), or correct the selector so that it matches exactly one element in the main frame. Nothing was captured.";
const SCREENSHOT_INVALID_SELECTOR_RECOVERY =
  "Correct the selector (CSS, or a Playwright selector such as text= or role=), or pass a ref from browser_read_page. Nothing was captured.";
const SCREENSHOT_NOT_VISIBLE_RECOVERY =
  "Make the element visible first (open its menu, section or tab, or wait for it with browser_wait_for state visible), or capture another element, a crop or the viewport. Nothing was captured.";
const SCREENSHOT_UNSTABLE_RECOVERY =
  "Wait for the page to settle (browser_wait_for, or a moment), then take the screenshot again; for an element that keeps moving, capture a crop of the viewport instead.";
const SCREENSHOT_IMAGE_TOO_LARGE_RECOVERY =
  'Use deliver "file" to get the capture as a file behind a link instead of an image, or capture a smaller region (a crop or a smaller element). No image was delivered.';
const SCREENSHOT_FILE_TOO_LARGE_RECOVERY =
  "Capture a smaller region: an element by ref or selector, or a crop. Viewport and full-page files are JPEG and usually smaller. No file was delivered.";
/** The longest image in bytes whose base64 form fits the server's image bound. */
const MAX_IMAGE_BYTES = Math.floor(MAX_IMAGE_BASE64_BYTES / 4) * 3;
const MAX_TYPED_KEYS_CHARS = 500;
const MAX_TYPED_KEYS_TOTAL_MS = 20_000;
/**
 * Longest wait for Chrome's browser process to report the windows and titles of tabs. It answers
 * at once even for a crashed tab or one held by a dialog; a lookup that does not answer in time
 * leaves the last known window and title.
 */
const TAB_PRESENTATION_TIMEOUT_MS = 2_000;
/**
 * Width of the outline that summary observations compare (!737): read_page keeps each tab's
 * whole-document outline at this width as the baseline, and a summary reads the page at the
 * same width, whatever its maxChars. maxChars only bounds the lines a summary reports.
 */
const OBSERVATION_BASELINE_CHARS = 30_000;
/** Longest wait for Chrome to say which document a tab shows (shownDocument), before and after an outline. */
const DOCUMENT_READ_TIMEOUT_MS = 2_000;
/**
 * Longest wait, once per tab, for Chrome to start reporting the tab's WebMCP registrations before the
 * runtime goes on (!785): before the first navigation of a tab browser_open_tab opens, and before an
 * agent's first action in any other tab. Watching goes on after it; the wait only bounds the delay.
 */
const WEBMCP_WATCH_WAIT_MS = 1_000;

/** Lines joined with newlines up to maxChars, cut at a line boundary. With cutLongFirst, a first line longer than maxChars is cut itself rather than dropped. */
function joinLines(lines: string[], maxChars: number, cutLongFirst = true): { text: string; clipped: boolean } {
  const limit = Math.max(0, maxChars);
  let text = "";
  for (const [index, line] of lines.entries()) {
    const next = index ? `${text}\n${line}` : line;
    if (next.length > limit) return { text: index || !cutLongFirst ? text : line.slice(0, limit), clipped: true };
    text = next;
  }
  return { text, clipped: false };
}

type ScriptException = { name: string; message: string; messageTruncated: boolean; line?: number; column?: number };
export type BrowserAction =
  | "list_tabs"
  | "list_downloads"
  | "get_download"
  | "open_tab"
  | "close_tab"
  | "navigate"
  | "set_viewport"
  | "read_page"
  | "screenshot"
  | "move_mouse"
  | "mouse_click"
  | "scroll"
  | "wait_for"
  | "form_input"
  | "keyboard"
  | "keyboard_type"
  | "run_js"
  | "upload_begin"
  | "upload_chunk"
  | "upload_attach"
  | "upload_abort"
  | "capabilities"
  | "batch"
  | "inspect"
  | "hover"
  | "drag"
  | "select_text"
  | "edit_text"
  | "events"
  | "handle_dialog"
  | "diagnostics"
  | "history"
  | "present"
  | "tab_lifecycle"
  | "clipboard"
  | "cancel_transfer"
  | "export_page"
  | "webmcp_list"
  | "webmcp_call";

export type BrowserExecutionContext = {
  sessionId?: string; operationId?: string; beforeDispatch?: () => void; screenshotStage?: (stage: ScreenshotStage) => void;
  /** open_tab: called with the new tab's ID before its first navigation starts. */
  onTabOpened?: (tabId: string) => void;
  /** open_tab: the browser context to open the tab in (an isolated browser session's); the default context otherwise. */
  openIn?: BrowserContext;
  /** handle_dialog with vaultId and names (!799): reads those values from the caller's local vault, after the sign-in's checks passed. */
  revealHttpAuth?: () => Promise<HttpAuthCredentials>;
};

/** A Chrome context the runtime follows: the default session's, or an isolated browser session's (browser-sessions.ts). */
export type BrowserContextOptions = {
  /** Where this context's tab state (tab IDs, ownership, viewports) is kept. */
  tabStatePath: string;
  browserSession: BrowserSessionLabel;
  /** An isolated browser session's Chrome, which runs without a startup window: a tab opened while it has no window opens in a minimized one. */
  background?: boolean;
  /** The context's untouched first page (about:blank), which its first open_tab uses. */
  startupPage?: Page;
};
type ContextEntry = { tabState: BrowserTabState; options: BrowserContextOptions; startupPage?: Page; onPage: (page: Page) => void; onWebError: (webError: WebError) => void };

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = value === undefined ? fallback : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function requireRef(value: unknown): string {
  // The preflight refuses a malformed ref first; this keeps that refusal definite.
  if (typeof value !== "string" || !REF_PATTERN.test(value)) throw invalidInput(REF_FORMAT_PROBLEM);
  return value;
}

// Playwright errors carry "Call log:" sections and eval/UtilityScript stack frames that
// mean nothing outside this process; keep only the human-readable part.
function stripCallLog(message: string): string {
  const withoutCallLog = message.split(/\n\s*Call log:/)[0] ?? message;
  return withoutCallLog
    .split("\n")
    .filter((line) => !/^\s+at\s/.test(line))
    .join("\n")
    .trim();
}

function isDestroyedContext(message: string): boolean {
  return /Execution context was destroyed|because of a navigation|Cannot find context with specified id|Target closed/i.test(message);
}

function refActionError(error: unknown, ref: string, verb: string): Error {
  const message = stripCallLog(error instanceof Error ? error.message : String(error));
  return new Error(
    `${message}\nRef ${ref} comes from the most recent browser_read_page snapshot of this tab. ` +
      `The ${verb} outcome may be uncertain. ` +
      BROWSER_RECOVERY,
    { cause: error },
  );
}

/** Playwright's own wait for an element ran out: a per-call timeout, not a cancellation. */
const playwrightTimeout = (error: unknown) => error instanceof Error && error.name === "TimeoutError";

/**
 * How far a Playwright click that timed out got, by the lines of its call log (!841, !842, !843):
 * "done" once its input was sent and done ("click action done"), after which Playwright waits only
 * for the navigation the click started to commit; "sent" once it began to send its input
 * ("performing click action") and nothing showed the input stopped before the element. Only the
 * last attempt counts: Playwright retries a click whose input its hit-target check stopped ("…
 * intercepts pointer events"), which never reached the element. Only whole lines count: those
 * that quote the page (an element's preview, a URL) always start or end with Playwright's own
 * words. The log itself is never returned.
 */
function clickProgress(error: unknown): "done" | "sent" | undefined {
  const lines = (error instanceof Error ? error.message : String(error))
    .replace(/\u001b\[[\d;]*m/g, "")
    .split("\n")
    .map((line) => line.trim().replace(/^-\s*/, "").replace(/^\d+\s*×\s*/, ""));
  const attempt = lines.slice(Math.max(lines.lastIndexOf("attempting click action"), lines.lastIndexOf("retrying click action")) + 1);
  if (attempt.includes("click action done")) return "done";
  const sent = attempt.lastIndexOf("performing click action");
  if (sent < 0 || attempt.slice(sent).some((line) => line.endsWith(" intercepts pointer events"))) return undefined;
  return "sent";
}

/** The click's input reached the page, which had not finished handling it in time (!843): unknown. */
const PAGE_BUSY_RECOVERY =
  "The click may have taken effect. Wait for its result with browser_wait_for (for example the text you expect), then read the page with browser_read_page, before repeating the click.";
const pageBusy = (ref: string) => new RuntimeFault("page_busy", PAGE_BUSY_RECOVERY, false, { ref });

/** The tab loads another page (!845): reads of the page it still shows wait for that page to commit. */
export const NAVIGATION_LOADING_RECOVERY =
  "Wait for that page with browser_wait_for (its text, url or a loadState), then read it again. To go elsewhere instead, use browser_navigate, which replaces that navigation. Nothing was dispatched.";

/**
 * Operations that read the tab's document, or act on an element of it, through its renderer: while
 * the main frame loads another page, Chrome answers none of their reads until that page commits
 * (!845). Raw input (clicks at x/y, keys, the mouse wheel), navigations, waits and the tab's events
 * do not need one. `pointerKnown`: the tab's last pointer position, where a wheel scroll without
 * x/y goes (otherwise it reads the viewport's center from the page).
 */
function readsDocument(action: BrowserAction, input: Record<string, unknown>, pointerKnown: boolean): boolean {
  switch (action) {
    case "read_page":
    case "inspect":
    case "screenshot":
    case "run_js":
    case "export_page":
    case "form_input":
    case "hover":
    case "select_text":
    case "edit_text":
    case "upload_attach":
    case "clipboard":
    case "capabilities":
    case "webmcp_list":
    case "webmcp_call":
      return true;
    case "scroll":
      if (input.ref === undefined && input.target === undefined && input.x === undefined && !pointerKnown) return true;
    // falls through
    case "mouse_click":
      return input.ref !== undefined || input.target !== undefined || input.screenshot !== undefined;
    case "drag":
    case "move_mouse":
      // Points of a screenshot are mapped with the page's geometry, a read of the page.
      return input.sourceRef !== undefined || input.screenshot !== undefined;
    default:
      return false;
  }
}

/** A bounded wait for optional metadata, which never holds an action's receipt. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Optional read timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A refusal made inside an action, after admission (!763): the runtime looked at
 * the target and sent it no input. Nothing reached the page (beforeDispatch) and
 * the action certainly did not happen (definite), so the result is retry-safe.
 * Recovery texts are constant; page data stays in details.
 */
const refusal = (code: string, recovery: string, details?: Record<string, unknown>) => new RuntimeFault(code, recovery, true, details, true);

/** A probe of an element that a document holding its frame covers there (framePath), as a probe of a covered element (!836). */
function coveredProbe(probe: Extract<PointerProbe, { kind: "element" | "stand_in" }>, path: Extract<FramePath, { kind: "covered" }>): PointerProbe {
  return {
    kind: "covered",
    point: probe.point,
    box: probe.box,
    ...(probe.standIn ? { standIn: probe.standIn } : {}),
    cover: path.cover,
    ...(path.layer ? { layer: path.layer } : {}),
    ...(path.passThrough ? { passThrough: true as const } : {}),
  };
}

/** A ref the page no longer has. Waiting cannot bring it back. */
const staleRef = (ref: string) =>
  refusal("ref_stale", "Read the page again with browser_read_page and use a current ref. Nothing was dispatched.", { ref });

/**
 * Arguments the runtime refuses before it dispatches anything (!729). The server
 * checks the same arguments first, so this means a CLI and a server of different
 * versions, or a direct call. `problem` is the runtime's own constant wording
 * about the arguments, never page data.
 */
const invalidInput = (problem: string) =>
  refusal(
    "invalid_browser_input",
    "Correct the arguments as result.problem says, then send the request again. If the server accepted them, this browser runtime and the server are different versions: ask the user to update the CLI. Nothing was dispatched.",
    { problem: problem.slice(0, 300) },
  );
const problemOf = (error: unknown) => (error instanceof Error ? error.message : "Invalid arguments.");

/** The browser session's Chrome stopped while it was used; its tabs are no longer followed (!729). */
const SESSION_STOPPED_RECOVERY =
  "Use browser_list_tabs to choose an open tab. Opening a tab in that browser session (browser_open_tab with its session) starts its Chrome again, still signed in; the terminal that runs browser-mcp says why it stopped.";

/** An action's target that matched no visible element, or several (!734). Candidates are page data, in result fields only. */
const TARGET_NOT_FOUND =
  "Correct the locator (exact: false matches case-insensitive substrings), wait for the element with browser_wait_for, or find it with a browser_read_page query and pass its ref. Hidden elements are not candidates, and an element in an iframe needs its ref. Nothing was dispatched.";
const TARGET_AMBIGUOUS =
  "Pass the ref of the intended element from candidates (or from a browser_read_page query), or narrow the locator, for example role with name. Nothing was dispatched.";
const TARGET_INVALID =
  "Correct the selector, or use role, text, label, placeholder or testId. For an element in an iframe, find it with a browser_read_page query and pass its ref. Nothing was dispatched.";
const TARGET_UNRESOLVED = "Wait for the page to settle (browser_wait_for), then try again. Nothing was dispatched.";

/** An element's border box in main-frame viewport CSS pixels, as Playwright's boundingBox() reports it. */
type ElementBox = { x: number; y: number; width: number; height: number };

/** Playwright could not parse a selector, as opposed to a page or connection failure. */
const invalidSelector = (error: unknown) =>
  error instanceof Error && /while parsing (?:css )?selector|Unknown engine|Unexpected token|is not a valid selector|Invalid selector/i.test(error.message);

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * A capture time as it appears in a screenshot file name: 20261114T131502.123Z. Milliseconds keep
 * the names of screenshots taken one after another apart, in a bundle too.
 */
const fileStamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "");

/**
 * An element found not visible only after the runtime scrolled toward it
 * (!735): definite and retry-safe, but not a refusal before dispatch, since the
 * page may have scrolled, as with screenshot_target_unstable.
 */
const notVisibleAfterScroll = () => new RuntimeFault("screenshot_target_not_visible", SCREENSHOT_NOT_VISIBLE_RECOVERY, false, undefined, true);

/**
 * The document rectangle an element screenshot captures (!735): the element's
 * border box plus the scroll position, widened to whole CSS pixels like
 * Playwright's enclosingIntRect, kept inside the document's origin and cut to
 * the full-page bounds (truncated). Like Playwright's element screenshots, a
 * capture beyond the viewport is used only for an element larger than it.
 */
function elementRegion(box: ElementBox, state: ScreenshotState): { region: CaptureRegion; element: Record<string, unknown> } {
  const left = Math.floor(box.x + state.scrollX + 1e-3);
  const top = Math.floor(box.y + state.scrollY + 1e-3);
  const right = Math.ceil(box.x + state.scrollX + box.width - 1e-3);
  const bottom = Math.ceil(box.y + state.scrollY + box.height - 1e-3);
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  const width = Math.min(right - x, MAX_FULL_PAGE_WIDTH);
  const height = Math.min(bottom - y, MAX_FULL_PAGE_HEIGHT);
  if (!(width >= 1 && height >= 1)) throw notVisibleAfterScroll();
  return {
    region: { kind: "document", x, y, width, height, fitsViewport: box.width <= state.width && box.height <= state.height },
    element: {
      element: { x: round2(box.x + state.scrollX), y: round2(box.y + state.scrollY), width: round2(box.width), height: round2(box.height) },
      truncated: width < right - x || height < bottom - y,
    },
  };
}

const TYPE_LIKE_A_PERSON =
  'Do what a person would: click it (browser_mouse_click with the same ref) to put the caret in it, press ControlOrMeta+A (browser_keyboard with keys ["a"] and modifiers ["ControlOrMeta"]) to select what you replace, then type with browser_keyboard_type.';
const EDITOR_TYPING_RULES =
  "A code editor applies its own typing rules to typed text, such as indenting new lines and closing brackets and quotes, so check the result with a screenshot.";

/**
 * form_input and edit_text replace set a field's whole value; these targets take
 * typed text instead, or no text at all (!763). Nothing was changed.
 */
function notAFormField(ref: string, info: InputKind, standIn = false): RuntimeFault {
  const kind = standIn ? "stand_in" : info.kind;
  const recovery =
    kind === "other"
      ? "This element is not a form field: form_input and edit_text replace set inputs, textareas, selects, checkboxes, radios and contenteditable elements. To enter text in a custom widget, click it with browser_mouse_click and type with browser_keyboard_type; for a custom menu or list, click the option. Nothing was changed."
      : `${kind === "stand_in" ? "This text field is drawn over by its widget, as a code editor's text input is: setting its value would not set the text the widget shows." : "This element takes typed text and holds no value to set, as a code editor's input (an EditContext or a custom textbox) does."} ${TYPE_LIKE_A_PERSON} ${EDITOR_TYPING_RULES} Nothing was changed.`;
  return refusal("not_a_form_field", recovery, { ref, kind, tag: info.tag });
}

/** What a typing result says about where the text went (!763). Constant text; the focused element is page data in `focused`. */
function typingNote(focused: FocusedElement | null | undefined): string | undefined {
  if (focused === undefined) return undefined;
  if (focused === null)
    return "Nothing that takes text had focus, so the keys went to the page itself. Click the field first (browser_mouse_click with its ref), then type.";
  if (focused.otherOrigin)
    return "Focus is in a frame of another origin, whose focused element cannot be read: check where the text went with a screenshot.";
  if (!focused.takesText) return "The focused element (focused) does not take text. Click the field first (browser_mouse_click with its ref), then type.";
  return focused.editor ? EDITOR_TYPING_RULES : undefined;
}

const STAND_IN_NOTE: Record<StandIn, string> = {
  behind: "drawn underneath its widget (a z-index below zero), as a code editor's text input is",
  transparent: "transparent, with its widget drawn in its place",
  clipped: "clipped to nothing inside its widget",
};

const roundPoint = (point: Point): Point => ({ x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 });

export type TabInfo = {
  tabId: string;
  windowId: string;
  title: string;
  url: string;
  /** The browser session the tab is in: the default session or an isolated one. */
  browserSession: BrowserSessionLabel;
  retention?: TabState["retention"];
  viewport?: TabState["viewport"];
  /** The tab crashed (tab-crash.ts): page actions in it are refused with tab_crashed. */
  crashed?: TabCrash;
  /** For a crashed tab: what still works in it, and how to continue. */
  recovery?: string;
};

/**
 * The tab state a result may carry. An explicit allowlist: TabState also holds
 * the opening session's ownerSessionId, the relay scope key with that session's
 * browser, credential, session and runtime instance IDs. It authorizes
 * tab_lifecycle here and must never reach results, receipts or agents.
 */
function tabStateView(state: TabState): Pick<TabInfo, "retention" | "viewport"> {
  return {
    retention: state.retention,
    ...(state.viewport ? { viewport: { width: state.viewport.width, height: state.viewport.height } } : {}),
  };
}

export type DownloadInfo = {
  downloadId: string;
  filename: string;
  size: number;
  modifiedAt: string;
};

/** A tab's window and title, as Chrome reports them. */
type TabPresentation = { windowId: string; title: string };

/**
 * A whole-document outline in the default view, rendered at OBSERVATION_BASELINE_CHARS (!737), and
 * the main-frame document it was read from (shownDocument, !800): what a summary compares with.
 */
type Outline = { text: string; url: string; clipped: boolean; document: string };

/**
 * How two outlines of one document at OBSERVATION_BASELINE_CHARS differ (!737, !784): the lines of
 * `current` that `baseline` lacks, and the lines of `baseline` gone from `current`. Where an outline
 * was cut at that width, lines past the last line both outlines share may only have moved across the
 * edge: they are neither new nor gone. Without a shared line, every line counts.
 */
function compareOutlines(baseline: Outline, current: Outline): { changed: string[]; removed: string[] } {
  const lines = current.text.split("\n").filter(Boolean);
  const kept = baseline.text.split("\n").filter(Boolean);
  const before = new Set(kept);
  const after = new Set(lines);
  const edge = (index: number, length: number) => (index < 0 ? length - 1 : index);
  const lastShared = baseline.clipped ? edge(lines.findLastIndex((line) => before.has(line)), lines.length) : lines.length - 1;
  const lastKept = current.clipped ? edge(kept.findLastIndex((line) => after.has(line)), kept.length) : kept.length - 1;
  return {
    changed: lines.filter((line, index) => index <= lastShared && !before.has(line)),
    removed: [...new Set(kept.filter((line, index) => index <= lastKept && !after.has(line)))],
  };
}

export class BrowserRuntime {
  private readonly screenshots = new Map<string, ScreenshotTransform>();
  private readonly ids = new WeakMap<Page, string>();
  private readonly pages = new Map<string, Page>();
  private readonly cursor = new Map<string, { x: number; y: number }>();
  private readonly viewportSessions = new Map<string, CDPSession>();
  /** Takeover Fit (live-fit.v1): the size a live viewer lays a tab out at, over the agent's viewport (see takeoverViewport). */
  private readonly takeoverViewports = new Map<string, BrowserViewport>();
  /** Per tab: the latest viewport change, so the agent's and a takeover's run in order. */
  private readonly viewportChanges = new Map<string, Promise<unknown>>();
  private readonly uploads: BrowserUploadStore<ElementHandle>;
  private readonly events = new WeakMap<Page, BrowserPageEvents>();
  private readonly webmcp = new WeakMap<Page, BrowserWebMCP>();
  private readonly initialization = new Map<Page, Promise<void>>();
  /** Every Chrome context the runtime follows, the default first; each keeps its own tab state. */
  private readonly contexts = new Map<BrowserContext, ContextEntry>();
  /** Each tab's summary baseline: the outline of its latest whole-document read, and the document it shows. */
  private readonly observations = new Map<string, Outline>();
  /** The outline a read_page result keeps as the baseline, for the observation that made the read. */
  private readonly outlines = new WeakMap<object, Outline>();
  /** Most recent page-affecting operation per tab, for observation freshness metadata. */
  private readonly lastActions = new Map<string, RecordedAction>();
  private readonly tabPresentation = new WeakMap<Page, TabPresentation>();
  private readonly savingDownloads = new Set<Promise<void>>();
  /**
   * Whether the runtime answers a site's HTTP sign-in in a tab now (!799), given whether an agent's
   * action runs there: otherwise Chrome shows its own prompt, for the person at the browser's
   * computer. Without it, only while an agent acts in the tab. NativeRuntime sets it.
   */
  httpAuthPolicy?: (tabId: string, acting: boolean) => boolean;

  constructor(
    /** The default session's context: the dedicated profile's own Chrome. */
    private readonly context: BrowserContext,
    private readonly downloadsPath: string,
    uploadsPath = `${downloadsPath}.uploads`,
    private readonly downloadHandler?: (download: Download, page: Page, downloadId: string) => Promise<Record<string, unknown>>,
    private readonly guardPage?: (page: Page) => Promise<void>,
    /** False with `--no-passkey-detection`: no passkey guard in pages (see passkey-guard.ts). */
    private readonly passkeyDetection = true,
    /** Longest side of a delivered screenshot in pixels (`--screenshot-max-edge`); larger captures are scaled down. */
    private readonly screenshotMaxEdge = MAX_IMAGE_DIMENSION,
  ) {
    this.uploads = new BrowserUploadStore(uploadsPath, (target) => {
      void target.dispose().catch(() => undefined);
    });
    fs.mkdirSync(downloadsPath, { recursive: true });
    this.addContext(context, { tabStatePath: `${downloadsPath}.tabs.json`, browserSession: { id: DEFAULT_BROWSER_SESSION, name: DEFAULT_BROWSER_SESSION } });
  }

  /**
   * Follow another Chrome's context: an isolated browser session's (browser-sessions.ts). Its
   * tabs get IDs like every other tab, so one runtime acts on the tabs of every session.
   */
  addContext(context: BrowserContext, options: BrowserContextOptions): void {
    if (this.contexts.has(context)) return;
    const entry: ContextEntry = {
      tabState: new BrowserTabState(context, options.tabStatePath),
      options,
      startupPage: options.startupPage,
      onPage: (page) => { this.track(page); },
      // One listener per context for every tab's uncaught errors: a page's own `pageerror` lacks the throw site.
      onWebError: (webError) => {
        const page = webError.page();
        if (page) this.events.get(page)?.pageError(webError);
      },
    };
    this.contexts.set(context, entry);
    for (const page of context.pages()) this.track(page);
    context.on("page", entry.onPage);
    context.on("weberror", entry.onWebError);
  }

  /**
   * Stop following an isolated browser session's context before its Chrome closes, and return
   * the IDs of its tabs, which are no longer addressable from now on. Its tab state is kept.
   */
  removeContext(context: BrowserContext): string[] {
    const entry = this.contexts.get(context);
    if (!entry || context === this.context) return [];
    context.off("page", entry.onPage);
    context.off("weberror", entry.onWebError);
    entry.tabState.suspend();
    this.contexts.delete(context);
    const removed: string[] = [];
    for (const [tabId, page] of this.pages) {
      if (page.context() !== context) continue;
      removed.push(tabId);
      this.forget(page, tabId);
    }
    return removed;
  }

  /** The open tabs of one followed context. */
  tabsIn(context: BrowserContext): string[] {
    return [...this.pages].filter(([, page]) => !page.isClosed() && page.context() === context).map(([tabId]) => tabId);
  }

  /** The browser session an open tab is in. */
  browserSessionOf(tabId: string): BrowserSessionLabel | undefined {
    const page = this.pages.get(tabId);
    const entry = page && !page.isClosed() ? this.contexts.get(page.context()) : undefined;
    return entry && { ...entry.options.browserSession };
  }

  private entryOf(page: Page): ContextEntry {
    const entry = this.contexts.get(page.context());
    if (!entry) throw new RuntimeFault("browser_session_stopped", SESSION_STOPPED_RECOVERY);
    return entry;
  }

  /** A page's per-tab state, dropped when it closes or its browser session stops. */
  private forget(page: Page, currentId: string) {
    this.uploads.closeTab(currentId);
    this.pages.delete(currentId);
    this.cursor.delete(currentId);
    this.observations.delete(currentId);
    this.lastActions.delete(currentId);
    this.initialization.delete(page);
    this.viewportSessions.delete(currentId); // Chrome detaches target sessions when the page closes.
    this.takeoverViewports.delete(currentId);
  }

  private track(page: Page): string {
    const existing = this.ids.get(page);
    if (existing) return existing;
    const { tabState } = this.entryOf(page);
    const id = crypto.randomUUID();
    this.ids.set(page, id);
    this.pages.set(id, page);
    this.events.set(page, new BrowserPageEvents(page, this.passkeyDetection, (acting) => this.answersHttpAuth(page, acting)));
    // Frames of documents restored from the back/forward cache (!794).
    followRestoredFrames(page);
    // Playwright's points and boxes of cross-site frames' elements at their iframes' content boxes (!837).
    correctCrossSiteFramePositions(page);
    page.on("framenavigated", () => { const tabId = this.ids.get(page); if (tabId) this.screenshots.delete(tabId); });
    this.webmcp.set(page, new BrowserWebMCP(page.context(), page));
    this.initialization.set(
      page,
      tabState
        .resolve(page)
        .then(async ({ state }) => {
          this.pages.delete(id);
          this.ids.set(page, state.tabId);
          // A tab whose browser session stopped meanwhile is no longer addressable.
          if (page.isClosed() || !this.contexts.has(page.context())) return;
          this.pages.set(state.tabId, page);
          if (state.viewport) await this.setViewport(page, state.tabId, state.viewport);
        })
        .catch(() => {
          /* Closed targets are removed by the close event. */
        }),
    );
    page.on("download", (download) => {
      const downloadId = crypto.randomUUID();
      const finish = this.events.get(page)!.startDownload(download, downloadId);
      const saving = Promise.resolve()
        .then(async () => { if (this.downloadHandler) { finish(await this.downloadHandler(download, page, downloadId)); } else { await download.cancel(); finish({ state: "canceled", readiness: "unavailable", code: "capture_unavailable" }); } })
        .catch((error) => {
          finish({ state: "failed", readiness: "unavailable", code: "download_capture_failed", recovery: "Inspect browser_list_downloads or browser_transfer_status with resourceId equal to downloadId. Do not automatically replay the website action." });
          process.stderr.write("[r5d-browser] failed to save download\n");
        })
        .finally(() => this.savingDownloads.delete(saving));
      this.savingDownloads.add(saving);
    });
    page.once("close", () => {
      this.forget(page, this.ids.get(page)!);
      void tabState.closed(page).catch(() => undefined);
    });
    return id;
  }

  private safeDownloadFilename(suggestedFilename: string): string {
    const basename = path
      .basename(suggestedFilename)
      .replace(/[\\/\0]/g, "-")
      .trim();
    if (!basename || basename === "." || basename === "..") return "download";
    const extension = path.extname(basename).slice(0, 30);
    let stem = basename.slice(0, basename.length - path.extname(basename).length) || "download";
    while (Buffer.byteLength(`${stem}${extension}`) > 200) stem = stem.slice(0, -1);
    return `${stem || "download"}${extension}`;
  }

  private availableDownloadPath(suggestedFilename: string): string {
    const filename = this.safeDownloadFilename(suggestedFilename);
    const extension = path.extname(filename);
    const stem = filename.slice(0, filename.length - extension.length) || "download";
    for (let suffix = 1; ; suffix += 1) {
      const candidate = suffix === 1 ? filename : `${stem}-${suffix}${extension}`;
      const candidatePath = path.join(this.downloadsPath, candidate);
      if (!fs.existsSync(candidatePath)) return candidatePath;
    }
  }

  private async persistDownload(download: Download): Promise<{ downloadId: string }> {
    const failure = await download.failure();
    if (failure) throw new Error(failure);
    const temporary = path.join(this.downloadsPath, `.${crypto.randomUUID()}.download`);
    let targetPath: string;
    try {
      await download.saveAs(temporary);
      targetPath = this.availableDownloadPath(download.suggestedFilename());
      fs.renameSync(temporary, targetPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    process.stdout.write(`[r5d-browser] downloaded ${path.basename(targetPath)}\n`);
    return { downloadId: this.downloadId(path.basename(targetPath)) };
  }

  private downloadId(filename: string): string {
    return Buffer.from(filename, "utf8").toString("base64url");
  }

  private resolveDownload(downloadId: unknown): { filename: string; filePath: string; stats: fs.Stats } {
    if (typeof downloadId !== "string" || !downloadId) throw new Error("downloadId is required.");
    const filename = Buffer.from(downloadId, "base64url").toString("utf8");
    if (this.downloadId(filename) !== downloadId || filename !== path.basename(filename) || filename.includes("\0")) {
      throw new Error("Invalid downloadId.");
    }
    const filePath = path.join(this.downloadsPath, filename);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(filePath);
    } catch {
      throw new Error(`Browser download ${downloadId} no longer exists.`);
    }
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Browser download is not a regular file.");
    return { filename, filePath, stats };
  }

  private async listDownloads(): Promise<DownloadInfo[]> {
    return fs
      .readdirSync(this.downloadsPath, { withFileTypes: true })
      .flatMap((entry): DownloadInfo[] => {
        if (!entry.isFile() || entry.name.startsWith(".")) return [];
        const { filename, stats } = this.resolveDownload(this.downloadId(entry.name));
        return [
          {
            downloadId: this.downloadId(filename),
            filename,
            size: stats.size,
            modifiedAt: stats.mtime.toISOString(),
          },
        ];
      })
      .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt) || left.filename.localeCompare(right.filename));
  }

  private async getDownloadChunk(input: Record<string, unknown>): Promise<
    DownloadInfo & {
      offset: number;
      nextOffset: number;
      eof: boolean;
      base64: string;
    }
  > {
    const { filename, filePath, stats } = this.resolveDownload(input.downloadId);
    const offset = input.offset === undefined ? 0 : Number(input.offset);
    const requestedBytes = input.maxBytes === undefined ? MAX_DOWNLOAD_CHUNK_BYTES : Number(input.maxBytes);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > stats.size) throw new Error("Invalid download offset.");
    if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 1) throw new Error("Invalid download chunk size.");
    const chunkSize = Math.min(requestedBytes, MAX_DOWNLOAD_CHUNK_BYTES, stats.size - offset);
    const bytes = Buffer.alloc(chunkSize);
    const handle = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let bytesRead = 0;
    try {
      const openedStats = fs.fstatSync(handle);
      if (!openedStats.isFile() || openedStats.dev !== stats.dev || openedStats.ino !== stats.ino) {
        throw new Error("Browser download changed before it could be read.");
      }
      bytesRead = fs.readSync(handle, bytes, 0, chunkSize, offset);
      const completedStats = fs.fstatSync(handle);
      if (completedStats.size !== stats.size || completedStats.mtimeMs !== stats.mtimeMs) {
        throw new Error("Browser download changed while it was being read.");
      }
    } finally {
      fs.closeSync(handle);
    }
    const nextOffset = offset + bytesRead;
    return {
      downloadId: this.downloadId(filename),
      filename,
      size: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      offset,
      nextOffset,
      eof: nextOffset === stats.size,
      base64: bytes.subarray(0, bytesRead).toString("base64"),
    };
  }

  page(tabId: unknown): Page {
    if (typeof tabId !== "string") throw new Error("tabId is required.");
    const page = this.pages.get(tabId);
    if (!page || page.isClosed()) throw new Error(`Browser tab ${tabId} is no longer open.`);
    return page;
  }

  pageEvents(page: Page): BrowserPageEvents { return this.events.get(page)!; }

  async idFor(page: Page): Promise<string> { this.track(page); await this.initialization.get(page); return this.ids.get(page)!; }

  /**
   * Reopen a tab saved when the browser last stopped (tab-restore.ts), as a user tab. Like
   * open_tab, the page is tracked, with its guards, before its first navigation. The
   * navigation is started, not awaited: the page keeps loading in the background, and one
   * that fails shows Chrome's error page. `reuse` is Chrome's untouched startup tab;
   * `createTarget` opens other tabs over a browser-level session (see openBackgroundTab).
   */
  async reopenTab(url: string, reuse?: Page, createTarget?: () => Promise<string>): Promise<void> {
    const page = reuse && !reuse.isClosed() && reuse.url() === "about:blank" ? reuse : await openBackgroundTab(this.context, false, undefined, createTarget);
    this.track(page);
    await this.initialization.get(page);
    await this.events.get(page)!.ready;
    void page.goto(url, { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS }).catch(() => undefined);
  }

  /**
   * A new blank tab in a followed context. An isolated browser session's Chrome uses its untouched
   * first page for its first tab, and opens a minimized window when it has no window at all
   * (it keeps running without one); the default context opens tabs as before sessions.
   */
  private async openTabIn(context: BrowserContext, newWindow: boolean): Promise<Page> {
    const entry = this.contexts.get(context);
    // Its Chrome stopped after the runtime started or found it: nothing was opened.
    if (!entry)
      throw refusal(
        "browser_session_stopped",
        "Open the tab again: the browser session's Chrome starts again, still signed in. The terminal that runs browser-mcp says why it stopped. No tab was opened.",
      );
    const startup = entry.startupPage;
    entry.startupPage = undefined;
    if (startup && !startup.isClosed() && startup.url() === "about:blank" && this.ids.has(startup)) return startup;
    const windowless = entry.options.background && !context.pages().some((page) => !page.isClosed());
    // Over a browser-level session, never through another tab: a dialog, or a busy or crashed
    // renderer, in the most recent tab would hold its session's detach (!789).
    return await openBackgroundTab(context, newWindow, undefined, windowless ? () => createMinimizedWindow(context) : undefined);
  }

  private refLocator(page: Page, ref: string) {
    return page.locator(refSelector(ref));
  }

  /** The element a ref names. A ref the page no longer has is refused at once (!763): waiting for it would only end in a timeout. */
  private async liveRef(page: Page, ref: string) {
    const locator = this.refLocator(page, ref);
    let count: number;
    try {
      count = await locator.count();
    } catch (error) {
      // A numbered ref whose frame is gone (it navigated or was removed).
      if (isGoneFrameRef(error)) throw staleRef(ref);
      throw error;
    }
    if (!count) throw staleRef(ref);
    return locator;
  }

  /** The ref an action acts on: its ref, or the one its target resolves to (!734). */
  private async actionRef(page: Page, input: Record<string, unknown>): Promise<{ ref: string; match?: CapturedMatch }> {
    if (input.target === undefined) return { ref: requireRef(input.ref) };
    return await this.targetRef(page, input.target as SnapshotTarget);
  }

  /**
   * The element an action's target names (!734): the visible matches of its
   * locator in the main document, read in the masked world like read_page
   * query matches. It waits up to five seconds for a match to appear. Exactly
   * one is acted on through its ref, the outline's or a DOM-backed one, as if
   * the caller had passed it. None or several are refused before any input,
   * with candidates (page data) to choose from.
   */
  private async targetRef(page: Page, target: SnapshotTarget): Promise<{ ref: string; match?: CapturedMatch }> {
    if (target.ref) return { ref: requireRef(target.ref) };
    const echo = { target };
    let selector: string;
    try {
      selector = snapshotSelector(page, target)!;
    } catch (error) {
      if (/frames/.test(error instanceof Error ? error.message : "")) throw refusal("target_invalid", TARGET_INVALID, echo);
      throw error;
    }
    const look = async (query: string, maxMatches: number): Promise<MatchesDocument> => {
      try {
        return await passwordSafeMatches(page, query, { timeout: REF_ACTION_TIMEOUT_MS, maxMatches });
      } catch (error) {
        // Closed and crashed tabs report as such; anything else happened before input.
        if (page.isClosed() || error instanceof RuntimeFault || /unavailable/i.test(error instanceof Error ? error.message : "")) throw error;
        throw refusal("target_unresolved", TARGET_UNRESOLVED, echo);
      }
    };
    const deadline = Date.now() + TARGET_WAIT_MS;
    for (;;) {
      let found: MatchesDocument | undefined;
      try {
        found = await look(selector, MAX_TARGET_CANDIDATES + 1);
      } catch (error) {
        // A navigation replaced the document during the look: look again.
        if (!(error instanceof RuntimeFault) || error.code !== "target_unresolved" || Date.now() >= deadline) throw error;
      }
      if (found?.invalidQuery) throw refusal("target_invalid", TARGET_INVALID, echo);
      if (found && found.matchCount === 1 && found.matches[0]) return { ref: found.matches[0].ref, match: found.matches[0] };
      if (found && found.matchCount > 1)
        throw refusal("target_ambiguous", TARGET_AMBIGUOUS, { ...echo, matchCount: found.matchCount, candidates: found.matches.slice(0, MAX_TARGET_CANDIDATES) });
      if (Date.now() >= deadline) {
        // Elements the locator nearly names: the same with substring matching,
        // or others of the same role.
        const near: SnapshotTarget[] = [];
        if (target.exact !== false && (target.name || target.text || target.label || target.placeholder)) near.push({ ...target, exact: false });
        if (target.role && target.name) near.push({ role: target.role });
        let candidates: CapturedMatch[] = [];
        for (const locator of near) {
          candidates = await look(snapshotSelector(page, locator)!, MAX_TARGET_CANDIDATES)
            .then((similar) => similar.matches)
            .catch(() => []);
          if (candidates.length) break;
        }
        throw refusal("target_not_found", TARGET_NOT_FOUND, {
          ...echo,
          matchCount: 0,
          ...(found?.hiddenMatchCount ? { hiddenMatchCount: found.hiddenMatchCount } : {}),
          candidates,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(150, Math.max(1, deadline - Date.now()))));
    }
  }

  /**
   * The element an element screenshot captures (!735), as Playwright's
   * locator.screenshot() finds it: exactly one match, visible, scrolled into
   * view once it holds still, and its border box. A ref goes through the same
   * ref resolution as clicks, so a ref the page no longer has is refused at once.
   * These reads and the scrolls run in Playwright's utility world, an isolated
   * world and over CDP: no page script runs, and none after the capture.
   */
  private async screenshotElement(page: Page, input: Record<string, unknown>): Promise<ElementBox> {
    const ref = input.ref === undefined ? undefined : requireRef(input.ref);
    let locator: Locator;
    if (ref !== undefined) locator = await this.liveRef(page, ref);
    else {
      locator = page.locator(String(input.selector));
      let count: number;
      try {
        count = await locator.count();
      } catch (error) {
        if (invalidSelector(error)) throw refusal("screenshot_target_invalid", SCREENSHOT_INVALID_SELECTOR_RECOVERY);
        throw error;
      }
      if (count !== 1) throw refusal(count ? "screenshot_target_ambiguous" : "screenshot_target_missing", SCREENSHOT_SELECTOR_RECOVERY, { matchCount: count });
    }
    const gone = () => (ref !== undefined ? staleRef(ref) : refusal("screenshot_target_missing", SCREENSHOT_SELECTOR_RECOVERY, { matchCount: 0 }));
    let handle: ElementHandle;
    try {
      handle = await locator.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS });
    } catch (error) {
      if (playwrightTimeout(error)) throw gone();
      throw error;
    }
    try {
      if (!(await handle.isVisible())) throw refusal("screenshot_target_not_visible", SCREENSHOT_NOT_VISIBLE_RECOVERY);
      const before = await handle.boundingBox();
      try {
        await handle.scrollIntoViewIfNeeded({ timeout: REF_ACTION_TIMEOUT_MS });
      } catch (error) {
        if (playwrightTimeout(error)) throw new RuntimeFault("screenshot_target_unstable", SCREENSHOT_UNSTABLE_RECOVERY, false, undefined, true);
        if (error instanceof Error && /not attached to the DOM|is detached/i.test(error.message)) throw gone();
        throw error;
      }
      let box = await handle.boundingBox();
      // Chrome scrolls an element that was partly in view only as far as the
      // nearest edge of the viewport, where a sticky header or footer can cover
      // it. One that fits the viewport is brought to its middle instead; one
      // already wholly in view is left where it is.
      if (before && box && box.width > 0 && box.height > 0) {
        const { state } = await this.observationSession(page, readViewportGeometry);
        const inView = (b: ElementBox) => b.x >= 0 && b.y >= 0 && b.x + b.width <= state.width && b.y + b.height <= state.height;
        const left = Math.round(box.x + box.width / 2 - state.width / 2);
        const top = Math.round(box.y + box.height / 2 - state.height / 2);
        if (!inView(before) && box.width <= state.width && box.height <= state.height && Number.isFinite(left) && Number.isFinite(top) && (left || top)) {
          await this.observationSession(page, (cdp) => evaluateIsolated(cdp, `scrollBy({ left: ${left}, top: ${top}, behavior: "instant" })`));
          box = await handle.boundingBox();
        }
      }
      if (!box || !(box.width > 0) || !(box.height > 0)) throw notVisibleAfterScroll();
      return box;
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  /**
   * A click or hover on a ref, made where a person would make it (!763).
   *
   * An element that a pointer reaches at its position, or one that is covered,
   * hidden or disabled for now, goes through Playwright's own checks, which wait
   * for it. A stand-in, an input its own widget draws over (a code editor's text
   * input, a styled checkbox's native input), is never reached itself: the
   * pointer goes to the widget drawn at its position, as a person's would. A
   * stand-in that something else covers is waited for and then refused before
   * any input. A wait that runs out says why.
   *
   * An element of an iframe that an ancestor document covers at its point (an
   * overlay of the page over the iframe) is waited for in the same way, and then
   * refused before any input as covered, naming the cover (frame-input.ts,
   * !836): the checks in the element's own frame do not see such a cover.
   *
   * An element of a cross-site frame of a document restored from the
   * back/forward cache takes its input on the frame's own target, where Chrome
   * places it right (frame-input.ts, !825): once it holds still between two
   * looks and every ancestor shows the frame at its position; until then it is
   * waited for, and then refused before any input.
   */
  private async pointAtRef(page: Page, tabId: string, ref: string, action: "click" | "hover", input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const locator = await this.liveRef(page, ref);
    const deadline = Date.now() + REF_ACTION_TIMEOUT_MS;
    const remaining = () => Math.max(1, deadline - Date.now());
    const button = input.button === "middle" || input.button === "right" ? input.button : "left";
    const clickCount = input.clickCount === 2 ? 2 : 1;
    const modifiers = Array.isArray(input.modifiers) ? (input.modifiers as Modifier[]) : [];
    // Its position held still between two looks: not mid-animation.
    const steady = (before: PointerProbe | undefined, now: Extract<PointerProbe, { kind: "element" | "stand_in" }>) =>
      (before?.kind === "element" || before?.kind === "stand_in") &&
      before.kind === now.kind &&
      Math.abs(before.point.x - now.point.x) < 1 &&
      Math.abs(before.point.y - now.point.y) < 1;
    let handle: ElementHandle;
    try {
      handle = await locator.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS });
    } catch (error) {
      if (playwrightTimeout(error)) throw staleRef(ref);
      throw error;
    }
    let direct: { target: FrameTarget; inRoot: number } | undefined;
    try {
      // The frames that hold it below the page's main frame: none for the page's own elements.
      const chain = await frameChain(handle);
      direct = await FrameTarget.forElement(page, chain);
      let scrolled = false;
      // Direct input: whether its frames were scrolled into view first (revealFrames).
      let revealed = false;
      let previous: PointerProbe | undefined;
      for (;;) {
        const probe = await probePointer(handle);
        if (probe.kind === "detached") throw staleRef(ref);
        const standIn = "standIn" in probe ? probe.standIn : undefined;
        if (probe.kind === "outside_viewport" && !scrolled) {
          if (direct && !revealed) {
            revealed = true;
            await revealFrames(chain, Math.min(remaining(), 2_000));
            continue;
          }
          scrolled = true;
          // The next look says what keeps it out of view.
          await handle.scrollIntoViewIfNeeded({ timeout: Math.min(remaining(), 2_000) }).catch(() => undefined);
          continue;
        }
        // Where a pointer at its point goes through the documents that hold its frame.
        const reachable = probe.kind === "element" || probe.kind === "stand_in" ? probe : undefined;
        const path = reachable && chain.length ? await framePath(chain, reachable.point, NAME_CHARS, direct?.inRoot) : undefined;
        // What keeps the pointer from it for now, when the deadline is reached.
        let blocked: PointerProbe = reachable && path?.kind === "covered" ? coveredProbe(reachable, path) : probe;
        if (path?.kind === "covered") {
          // An ancestor document covers its frame there: waited for, nothing dispatched.
        } else if (direct && reachable) {
          if (!path) {
            // A transformed or vanished frame: Playwright's input, as for any other frame.
            direct.target.dispose();
            direct = undefined;
            continue;
          }
          if (steady(previous, reachable)) {
            if (path.kind === "reached") {
              this.cursor.delete(tabId);
              try {
                if (action === "click") await direct.target.click(path.root, button, clickCount);
                else await direct.target.hover(path.root, modifiers);
              } catch (error) {
                throw refActionError(error, ref, action);
              }
              if (reachable.kind === "element") return { cursorKnown: false };
              return await this.standInResult(page, handle, reachable, action, undefined);
            }
            if (path.kind === "outside_viewport" && (!revealed || !scrolled)) {
              // Its frames first, then the element in them.
              if (!revealed) {
                revealed = true;
                await revealFrames(chain, Math.min(remaining(), 2_000));
              } else {
                scrolled = true;
                await handle.scrollIntoViewIfNeeded({ timeout: Math.min(remaining(), 2_000) }).catch(() => undefined);
              }
              continue;
            }
            blocked = { kind: "outside_viewport" };
          }
        } else if (probe.kind === "stand_in") {
          if (steady(previous, probe)) {
            const point = roundPoint(await this.pagePoint(handle, probe));
            this.cursor.delete(tabId);
            if (action === "click") await page.mouse.click(point.x, point.y, { button, clickCount });
            else {
              for (const modifier of modifiers) await page.keyboard.down(modifier);
              try {
                await page.mouse.move(point.x, point.y);
              } finally {
                for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
              }
            }
            this.cursor.set(tabId, point);
            return await this.standInResult(page, handle, probe, action, point);
          }
        } else if (!direct && (!standIn || probe.kind === "element")) {
          // Locator clicks can scroll, navigate, or remove their target: the old
          // cursor is no longer trustworthy.
          this.cursor.delete(tabId);
          // Playwright's click waits for the navigation it starts; a dialog that holds that
          // navigation does not count toward this wait (!841).
          const deadline = action === "click" ? this.events.get(page)?.navigationDeadline(remaining()) : undefined;
          try {
            if (action === "click") await locator.click({ button, clickCount, timeout: remaining() });
            else await locator.hover({ timeout: remaining(), modifiers });
          } catch (error) {
            // Made, although Playwright's wait for the navigation it started ran out (!841, !842), or
            // its input reached a page that had not finished handling it (!843).
            const made = action === "click" ? await this.madeClick(page, error, deadline) : undefined;
            if (made === "busy") throw pageBusy(ref);
            if (made) return { cursorKnown: false, ...(made === "loading" ? NAVIGATION_LOADING : {}) };
            throw await this.pointerFailure(error, handle, ref, action);
          } finally {
            deadline?.stop();
          }
          return { cursorKnown: false };
        }
        // A stand-in that something other than its widget covers, or that cannot
        // be scrolled into view, for now; an element whose frame an ancestor
        // document covers; or an element that direct input waits for. Nothing has
        // been dispatched.
        if (Date.now() >= deadline) {
          const { reason, problem, next } = pointerProblem(blocked);
          throw refusal(
            "target_not_actionable",
            `The ref was not ${action === "click" ? "clicked" : "hovered"}: ${standIn ? `${standInState(standIn)}, and ` : ""}${problem}. Nothing was dispatched. ${next}`,
            { ref, reason, ...(blocked.kind === "covered" ? { cover: blocked.cover, ...(blocked.layer ? { layer: blocked.layer } : {}) } : {}) },
          );
        }
        previous = probe;
        await new Promise((resolve) => setTimeout(resolve, probe.kind === "stand_in" || direct || path?.kind === "covered" ? 50 : 150));
      }
    } finally {
      void handle.dispose().catch(() => undefined);
      direct?.target.dispose();
    }
  }

  /** A click or hover that went to a stand-in's widget: at `point` of the page, or on its frame's own target (direct input). */
  private async standInResult(
    page: Page,
    handle: ElementHandle,
    probe: Extract<PointerProbe, { kind: "stand_in" }>,
    action: "click" | "hover",
    point: Point | undefined,
  ): Promise<Record<string, unknown>> {
    // Optional reads: a click that navigates must not hold the receipt.
    const focused = action === "click" ? await withTimeout(focusWithin(handle), 1_000).catch(() => undefined) : undefined;
    // A widget can take focus into another of its elements, as Monaco does
    // from its hidden textarea to its EditContext: say which.
    const elsewhere = focused === false ? await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined) : undefined;
    return {
      ...(point ? { ...point, cursorKnown: true } : { cursorKnown: false }),
      standIn: { reason: probe.standIn, widget: probe.widget },
      ...(focused === undefined ? {} : { focused }),
      ...(elsewhere ? { focusedElement: focusedView(elsewhere) } : {}),
      note:
        `This ref is ${STAND_IN_NOTE[probe.standIn]}, so the ${action} went to its widget (standIn.widget)${point ? " at x/y" : ""}, where a person would ${action}.` +
        (focused
          ? " Focus is now in this ref."
          : elsewhere
            ? ` Focus is now in the element named in focusedElement${elsewhere.takesText ? ", which takes typing" : ""}.`
            : ""),
    };
  }

  /**
   * A probe's point, in its frame's viewport, in the page's viewport: the
   * element's box in the frame and in the page map it across, transforms of the
   * frame included.
   */
  private async pagePoint(handle: ElementHandle, probe: Extract<PointerProbe, { point: Point }>): Promise<Point> {
    const frame = await handle.ownerFrame();
    if (!frame?.parentFrame()) return probe.point;
    const box = await handle.boundingBox();
    if (!box) return probe.point;
    const width = probe.box.right - probe.box.left,
      height = probe.box.bottom - probe.box.top;
    return {
      x: box.x + (probe.point.x - probe.box.left) * (width > 0 ? box.width / width : 1),
      y: box.y + (probe.point.y - probe.box.top) * (height > 0 ? box.height / height : 1),
    };
  }

  /**
   * An action on a ref whose wait ran out says why (!763). Playwright's message
   * is never classified or returned; before, the agent read only
   * execution_timeout. Playwright may have acted before its wait ran out, so the
   * outcome stays unknown.
   */
  private async pointerFailure(error: unknown, target: ElementHandle | Locator, ref: string, action: string): Promise<Error> {
    if (!playwrightTimeout(error)) return refActionError(error, ref, action);
    let probe = await withTimeout(probePointer(target, 2_000), 2_000).catch((): PointerProbe => ({ kind: "detached" }));
    // A cover in a document that holds its frame took the pointer (!836): the probe in its own frame cannot see one.
    if (probe.kind === "element" || probe.kind === "stand_in") probe = (await withTimeout(this.ancestorCover(target, probe), 2_000).catch(() => undefined)) ?? probe;
    const { reason, problem, next } = pointerProblem(probe);
    return new RuntimeFault(
      "target_not_actionable",
      `The ${action} on this ref waited ${REF_ACTION_TIMEOUT_MS / 1000} seconds: ${problem}. It probably did not happen, but check the page before repeating it. ${next}`,
      false,
      { ref, reason, ...(probe.kind === "covered" ? { cover: probe.cover, ...(probe.layer ? { layer: probe.layer } : {}) } : {}) },
    );
  }

  /**
   * A click Playwright made, whose wait ran out (!841, !842, !843). Playwright's `locator.click`
   * waits after the click for the navigation it started to commit, within the click's own five
   * seconds, and its call log says how far the click got (clickProgress).
   * - A dialog held the tab meanwhile and the click's input was sent: an HTTP sign-in holds the
   *   navigation after the click, a beforeunload dialog the click's input itself until it is
   *   answered. The click then waits for its answer (heldClickNavigation).
   * - Otherwise the click was made, and the page it opens was still loading, once its input was
   *   done, or once it was sent while the tab's main frame loads another page (a click in a frame
   *   whose page then loads gets no further in Playwright's log): "loading".
   * - Its input was sent and nothing explains the wait: the page had not finished handling the
   *   click, a script of it still ran (Chrome acknowledges input once the page's handlers ran):
   *   "busy", an unknown outcome.
   * "done" says that the click ended otherwise; undefined leaves the failure what it was
   * (pointerFailure): its input never reached the element.
   */
  private async madeClick(page: Page, error: unknown, deadline: NavigationDeadlineHandle | undefined): Promise<"done" | "loading" | "busy" | undefined> {
    if (!playwrightTimeout(error)) return undefined;
    const progress = clickProgress(error);
    if (!progress) return undefined;
    const loading = () => progress === "done" || !!this.events.get(page)?.navigationLoading();
    if (deadline?.wasHeld()) return (await this.heldClickNavigation(page, deadline)) === "expired" && loading() ? "loading" : "done";
    return loading() ? "loading" : "busy";
  }

  /**
   * The wait of a click whose navigation or input a dialog held (!841). Playwright's wait counted
   * the dialog's time; this one does not: it waits for the main frame's commit while the dialog is
   * open, at most DIALOG_WAIT_MS, and otherwise for the rest of the click's time. "commit" when its
   * navigation committed (or the tab closed); "expired" when the rest of the click's time ran out
   * first: the navigation still loads, or the dialog closed without one (a beforeunload the user
   * stayed for). A dialog nobody answered ends the click as unknown, as a navigation that dialog
   * holds does.
   */
  private async heldClickNavigation(page: Page, deadline: NavigationDeadlineHandle): Promise<"commit" | "expired"> {
    let committed!: () => void;
    const commit = new Promise<"commit">((resolve) => (committed = () => resolve("commit")));
    const onCommit = (frame: Frame) => {
      if (frame === page.mainFrame()) committed();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    page.on("framenavigated", onCommit);
    page.on("close", committed);
    try {
      const outcome = await Promise.race([
        commit,
        deadline.expired.then(
          () => "expired" as const,
          () => "expired" as const,
        ),
        new Promise<"bound">((resolve) => (timer = setTimeout(() => resolve("bound"), DIALOG_WAIT_MS))),
      ]);
      if (outcome === "bound" && deadline.held()) {
        // Nobody answered the dialog: the click ends as unknown, as a navigation that dialog holds does.
        this.events.get(page)?.markUnanswered();
        throw new Error(`Timeout ${DIALOG_WAIT_MS}ms exceeded while a dialog held the navigation the click started.`);
      }
      return outcome === "commit" ? "commit" : "expired";
    } finally {
      clearTimeout(timer);
      page.off("framenavigated", onCommit);
      page.off("close", committed);
    }
  }

  /** A probe of an element of an iframe as covered, when a document that holds its frame covers the frame at the probe's point (frame-input.ts, !836). */
  private async ancestorCover(target: ElementHandle | Locator, probe: Extract<PointerProbe, { kind: "element" | "stand_in" }>): Promise<PointerProbe | undefined> {
    const handle = "count" in target ? await target.elementHandle({ timeout: 1_000 }).catch(() => undefined) : target;
    if (!handle) return undefined;
    try {
      const chain = await frameChain(handle);
      const path = chain.length ? await framePath(chain, probe.point, NAME_CHARS) : undefined;
      return path?.kind === "covered" ? coveredProbe(probe, path) : undefined;
    } finally {
      if (handle !== target) void handle.dispose().catch(() => undefined);
    }
  }

  /** An input its own widget draws over, such as a code editor's text input: setting its value would not set the text the widget shows (!763). */
  private async coveredStandIn(target: Locator): Promise<boolean> {
    const probe = await probePointer(target, REF_ACTION_TIMEOUT_MS);
    return "standIn" in probe && !!probe.standIn && probe.kind !== "element";
  }

  /**
   * Pointer input at a point of the page (viewport CSS pixels): on the target of the frame there
   * when that is a cross-site frame of a document restored from the back/forward cache, at that
   * frame's coordinates, where Chrome may still map page coordinates by the frame's position from
   * before the restore (frame-input.ts, !834); otherwise through the page, as before.
   */
  private async atPoint<T>(page: Page, point: Point, onTarget: (target: FrameTarget, local: Point) => Promise<T>, onPage: () => Promise<T>): Promise<T> {
    const routed = await FrameTarget.at(page, point);
    if (!routed) return await onPage();
    try {
      return await onTarget(routed.target, routed.local);
    } finally {
      routed.target.dispose();
    }
  }

  /**
   * A drag that starts and ends in the same cross-site frame of a restored document goes to that
   * frame's target (frame-input.ts, !834): from the point where a pointer reaches each ref (its
   * probe, mapped through the frames' content boxes, not Playwright's boxes, !837), or its from/to.
   * A drag between frames, or out of one, and every drag anywhere else go through the page
   * (browser-controls.ts drag): undefined then.
   */
  private async dragInFrame(page: Page, input: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    if (!showsRestoredDocument(page)) return undefined;
    const [from, to] = input.sourceRef
      ? await Promise.all([input.sourceRef, input.targetRef].map((ref) => this.refPagePoint(page, String(ref))))
      : [input.from as Point, input.to as Point];
    if (!from || !to) return undefined;
    const start = await FrameTarget.at(page, from);
    if (!start) return undefined;
    const end = await FrameTarget.at(page, to, start.target);
    try {
      if (end?.target !== start.target) return undefined;
      const modifiers = (input.modifiers ?? []) as Modifier[];
      for (const modifier of modifiers) await page.keyboard.down(modifier);
      try {
        await dragOnTarget(start.target, start.local, end.local, Number(input.steps ?? 10), modifierBits(modifiers));
      } finally {
        for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
      }
      return { dispatched: true, outcomeVerified: false };
    } finally {
      start.target.dispose();
      if (end && end.target !== start.target) end.target.dispose();
    }
  }

  /** Where a pointer at a ref's element reaches it, in the page's viewport: its probe's point through the frames that hold it; undefined when none does now. */
  private async refPagePoint(page: Page, ref: string): Promise<Point | undefined> {
    const handle = await this.refLocator(page, ref)
      .elementHandle({ timeout: REF_ACTION_TIMEOUT_MS })
      .catch(() => undefined);
    if (!handle) return undefined;
    try {
      const probe = await probePointer(handle);
      if (probe.kind !== "element" && probe.kind !== "stand_in") return undefined;
      const path = await framePath(await frameChain(handle), probe.point, NAME_CHARS);
      return path?.kind === "reached" ? path.page : undefined;
    } finally {
      void handle.dispose().catch(() => undefined);
    }
  }

  /** An element of an iframe: its clicks go through pointAtRef, which checks the documents that hold its frame (frame-input.ts, !836, !825). */
  private async inChildFrame(target: Locator): Promise<boolean> {
    const handle = await target.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS }).catch(() => undefined);
    if (!handle) return false;
    try {
      return (await frameChain(handle)).length > 0;
    } finally {
      void handle.dispose().catch(() => undefined);
    }
  }

  /**
   * form_input's checked (!763): a checkbox or radio whose native input is a
   * stand-in under the box its page draws is clicked where that box or its label
   * is, as a person would, and its state checked afterwards. The result's own
   * fields: NAVIGATION_LOADING when that click was made while the page it opens
   * was still loading (!842).
   */
  private async setCheckedAtRef(page: Page, tabId: string, locator: Locator, ref: string, checked: boolean): Promise<Record<string, unknown>> {
    const state = () =>
      locator.evaluate((element) => ({ checked: (element as HTMLInputElement).checked, radio: (element as HTMLInputElement).type === "radio" }), undefined, {
        timeout: REF_ACTION_TIMEOUT_MS,
      });
    const before = await state();
    if (before.checked === checked) return {};
    if (before.radio && !checked)
      throw refusal("invalid_browser_input", "A radio button is unchecked by checking another radio button of its group. Nothing was changed.", { ref });
    // A stand-in's widget, and an element of an iframe (frame-input.ts: a cover in a document that
    // holds its frame, a cross-site frame of a restored document), take the click where pointAtRef makes it.
    if ((await this.inChildFrame(locator)) || (await this.coveredStandIn(locator))) {
      const clicked = await this.pointAtRef(page, tabId, ref, "click", {});
      // The click opens another page, still loading: the state of a box the page is leaving is moot.
      if (clicked.navigationLoading) return NAVIGATION_LOADING;
      if ((await state()).checked !== checked)
        throw new RuntimeFault(
          "check_state_unchanged",
          `Take a screenshot to see the state of its widget before trying again; the click may have had another effect.`,
          false,
          { ref },
        );
      return {};
    }
    this.cursor.delete(tabId); // setChecked dispatches a locator click.
    try {
      await locator.setChecked(checked, { timeout: REF_ACTION_TIMEOUT_MS });
    } catch (error) {
      // Its click's input reached the page (!842, !843). Then the page loads another one, whose
      // commit Playwright's check of the box waited for, or the page had not finished handling it.
      const progress = playwrightTimeout(error) ? clickProgress(error) : undefined;
      if (progress && this.events.get(page)?.navigationLoading()) return NAVIGATION_LOADING;
      if (progress) throw pageBusy(ref);
      throw await this.pointerFailure(error, locator, ref, "form_input");
    }
    return {};
  }

  private async gotoSettled(page: Page, url: string): Promise<{ downloadStarted?: true }> {
    const mark = this.events.get(page)?.frameDocumentMark();
    try {
      await this.navigating(page, (timeout) => page.goto(url, { waitUntil: "domcontentloaded", timeout }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A URL that answers with an attachment starts a browser download instead of
      // a navigation. The tab keeps its current document and the download is
      // captured like a clicked one; this is not a navigation failure.
      if (/Download is starting/i.test(message)) return { downloadStarted: true };
      // Chromium reports ERR_ABORTED when the site immediately replaces the tracked
      // navigation (client-side redirect). The tab itself is fine — settle on the new navigation.
      if (!/ERR_ABORTED|interrupted by another navigation/i.test(message)) throw new Error(stripCallLog(message));
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
    }
    await this.framesSettled(page, mark);
    return {};
  }

  /**
   * An action's navigation, with NAVIGATION_TIMEOUT_MS of time in which no dialog holds the tab
   * (!838). An open HTTP sign-in or JavaScript dialog pauses that deadline, so the action stays
   * pending until the dialog is answered, dismissed or closed, as documented. `navigate` gets
   * Playwright's own timeout, which also bounds a dialog nobody answers (DIALOG_WAIT_MS), and
   * `expired`, which rejects as a Playwright timeout once the deadline ran out; what `navigate`
   * still waits for then ends with Playwright's timeout, or with the next navigation.
   */
  private async navigating<T>(page: Page, navigate: (timeout: number, expired?: Promise<never>) => Promise<T>): Promise<T> {
    const events = this.events.get(page);
    const deadline = events?.navigationDeadline(NAVIGATION_TIMEOUT_MS);
    if (!events || !deadline) return await navigate(NAVIGATION_TIMEOUT_MS);
    const work = navigate(NAVIGATION_TIMEOUT_MS + DIALOG_WAIT_MS, deadline.expired);
    try {
      return await Promise.race([work, deadline.expired]);
    } catch (error) {
      // Playwright's own timeout while a dialog still holds the navigation: nobody answered it.
      if (deadline.held() && /Timeout \d+ms exceeded/i.test(error instanceof Error ? error.message : String(error))) events.markUnanswered();
      throw error;
    } finally {
      deadline.stop();
      work.catch(() => undefined);
    }
  }

  /**
   * After a navigation's DOMContentLoaded: a moment for the documents of same-origin frames that the
   * page began to load before it, so that an HTTP sign-in one of them asks for ends the navigation's
   * action, as the page's own does (browser-events.ts framesSettled, !833).
   */
  private async framesSettled(page: Page, mark: number | undefined) {
    if (mark !== undefined) await this.events.get(page)?.framesSettled(mark, page.url(), FRAME_DOCUMENT_SETTLE_MS);
  }

  /**
   * Tab info. `presented` holds the windows and titles of a lookup that covered this page
   * (listTabs); without it, the page's own is looked up.
   */
  private async tabInfo(page: Page, presented?: Map<Page, TabPresentation>): Promise<TabInfo> {
    this.track(page);
    await this.initialization.get(page);
    const tabId = this.ids.get(page)!;
    const { tabState, options } = this.entryOf(page);
    const { targetId, state } = await tabState.resolve(page);
    const found = (presented ?? (await this.presentation([{ page, targetId }]))).get(page);
    if (found) this.tabPresentation.set(page, found);
    const { windowId, title } = found ?? this.tabPresentation.get(page) ?? { windowId: "unknown", title: "" };
    const crash = this.events.get(page)?.crash();
    // Window IDs are Chrome's own, per browser session: browserSession tells same-numbered windows apart.
    return {
      tabId,
      windowId,
      title,
      url: page.url(),
      browserSession: { ...options.browserSession },
      ...tabStateView(state),
      ...(crash ? { crashed: crash, recovery: TAB_CRASH_RECOVERY[crash] } : {}),
    };
  }

  /**
   * The windows and titles of tabs, from each Chrome's browser target, never from a session on a
   * tab: Chrome holds the commands of a crashed renderer until the tab is reloaded, including the
   * detach of a session attached to it, and a modal dialog can hold a page. The browser process
   * answers at once in both cases. One lookup per Chrome (each isolated browser session runs its
   * own), bounded by TAB_PRESENTATION_TIMEOUT_MS; a tab missing from the result keeps its last
   * known window and title.
   */
  private async presentation(targets: { page: Page; targetId: string }[]): Promise<Map<Page, TabPresentation>> {
    const found = new Map<Page, TabPresentation>();
    const byBrowser = new Map<Browser, { page: Page; targetId: string }[]>();
    for (const target of targets) {
      const browser = target.page.context().browser();
      if (browser) byBrowser.set(browser, [...(byBrowser.get(browser) ?? []), target]);
    }
    const lookUp = async (browser: Browser, entries: { page: Page; targetId: string }[]) => {
      const cdp = await browser.newBrowserCDPSession();
      try {
        const titles = new Map((await cdp.send("Target.getTargets")).targetInfos.map((info) => [info.targetId, info.title]));
        await Promise.all(
          entries.map(async ({ page, targetId }) => {
            const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
            found.set(page, { windowId: String(windowId), title: titles.get(targetId) ?? "" });
          }).map((lookup) => lookup.catch(() => undefined)),
        );
      } finally {
        void cdp.detach().catch(() => undefined);
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...byBrowser].map(([browser, entries]) => lookUp(browser, entries).catch(() => undefined))),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TAB_PRESENTATION_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    // Lookups that answer late do not change a result already given.
    return new Map(found);
  }

  async listTabs(): Promise<TabInfo[]> {
    await Promise.all(this.initialization.values());
    const pages = [...this.pages.values()].filter((page) => !page.isClosed());
    const targets = await Promise.all(pages.map(async (page) => ({ page, targetId: (await this.entryOf(page).tabState.resolve(page)).targetId })));
    const presented = await this.presentation(targets);
    return await Promise.all(pages.map((page) => this.tabInfo(page, presented)));
  }

  async drainDownloads(): Promise<void> {
    await Promise.all(this.savingDownloads);
  }

  private async setViewport(page: Page, tabId: string, viewport: BrowserViewport | null) {
    // A takeover's Fit stays over the agent's viewport until it ends (takeoverViewport); then this one applies.
    const fitted = this.takeoverViewports.has(tabId);
    if (!fitted) await this.inOrder(tabId, () => this.overrideViewport(page, tabId, viewport));
    if (viewport && !fitted) {
      const ready = await page.waitForFunction(
        ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
        viewport,
        { timeout: 5_000 },
      );
      await ready.dispose();
    }
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { tabId, ...actual, reset: viewport === null };
  }

  /**
   * Own a target-scoped override, not the OS window: page.setViewportSize() also resizes the
   * shared window and cannot restore its natural viewport. The tab's session stays attached
   * until reset or close (detaching clears the override). The agent's viewport and a
   * takeover's Fit share it, so the two never fight.
   */
  private async overrideViewport(page: Page, tabId: string, viewport: BrowserViewport | null) {
    const existing = this.viewportSessions.get(tabId);
    if (viewport) {
      const cdp = existing ?? (await page.context().newCDPSession(page));
      try {
        await cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 0, mobile: false });
        this.viewportSessions.set(tabId, cdp);
      } catch (error) {
        if (!existing) await cdp.detach().catch(() => undefined);
        throw error;
      }
    } else if (existing) {
      await existing.send("Emulation.clearDeviceMetricsOverride");
      this.viewportSessions.delete(tabId);
      await existing.detach().catch(() => undefined);
    }
    // The pointer's position and screenshot points belong to the old layout.
    this.cursor.delete(tabId);
    this.screenshots.delete(tabId);
  }

  /** Run a tab's viewport changes one after another, in the order they were asked for. */
  private inOrder<T>(tabId: string, change: () => Promise<T>): Promise<T> {
    const result = (this.viewportChanges.get(tabId) ?? Promise.resolve()).then(change);
    const settled = result.catch(() => undefined);
    this.viewportChanges.set(tabId, settled);
    void settled.then(() => { if (this.viewportChanges.get(tabId) === settled) this.viewportChanges.delete(tabId); });
    return result;
  }

  /**
   * Takeover Fit (live-fit.v1): lay the tab out at the size a live viewer asks for while the
   * user controls it, over the agent's own viewport; null gives it back the agent's viewport,
   * or its window's size. The tab's stored state never changes. It does not wait for the page
   * to lay itself out (a tab Chrome does not show may run no animation frame); the pictures
   * report their own size.
   */
  async takeoverViewport(tabId: string, viewport: BrowserViewport | null): Promise<void> {
    const page = this.pages.get(tabId);
    if (!page || page.isClosed()) { this.takeoverViewports.delete(tabId); return; }
    if (viewport) this.takeoverViewports.set(tabId, { width: viewport.width, height: viewport.height });
    else if (!this.takeoverViewports.delete(tabId)) return;
    await this.inOrder(tabId, async () => {
      if (page.isClosed()) return;
      const own = (await this.entryOf(page).tabState.resolve(page)).state.viewport ?? null;
      // The latest request wins whatever ran meanwhile.
      await this.overrideViewport(page, tabId, this.takeoverViewports.get(tabId) ?? own);
    });
  }

  hasPendingInteraction(): boolean {
    return [...this.pages.values()].some((page) => !!this.events.get(page)?.activeDialog() || !!this.events.get(page)?.pendingAction());
  }

  /** See httpAuthPolicy (!799). */
  private answersHttpAuth(page: Page, acting: boolean): boolean {
    const tabId = this.ids.get(page);
    if (!tabId || page.isClosed()) return false;
    return this.httpAuthPolicy ? this.httpAuthPolicy(tabId, acting) : acting;
  }

  /**
   * Gives open HTTP sign-ins to Chrome's own prompt (!799), in one tab or in every tab: nobody can
   * answer them through the runtime now (it disconnected or paused, or the tab went to the user).
   */
  handHttpAuthToChrome(reason: string, tabId?: string): void {
    for (const [id, page] of this.pages) if (tabId === undefined || id === tabId) this.events.get(page)?.handHttpAuthToChrome(reason);
  }

  /**
   * Refuse, before dispatch, an operation that a crashed tab cannot run (tab-crash.ts): Playwright
   * keeps a crashed page crashed for good, and Chrome holds a crashed renderer's commands until a
   * reload. Also for operations that plugins run in a tab.
   */
  assertCrashAllows(page: Page, action: string, input: Record<string, unknown>): void {
    const events = this.events.get(page);
    const crash = events?.crash();
    if (!crash) return;
    // A crashed tab is reloaded and observed over its long-lived session (reloadCrashed).
    if (!crashAllows(crash, action, input) || (action === "history" && !events!.session())) throw tabCrashed(crash);
  }

  /**
   * Record a tab's most recent page-affecting operation (pageState.lastAction).
   * Actions dispatched through execute() record themselves; a plugin calls this
   * for work it dispatches to the page itself, such as attaching files (!586).
   */
  noteAction(tabId: string, operation: string) {
    const page = this.pages.get(tabId);
    if (page && !page.isClosed()) this.lastActions.set(tabId, { operation, endedAt: Date.now() });
  }

  /**
   * Sample runtime-local freshness state at the moment an observation was taken.
   * Document state, when available for free, is merged afterwards.
   */
  private observedAt(page: Page, tabId: string, capturedAt = Date.now()) {
    const events = this.events.get(page)!,
      network = events.networkState(capturedAt),
      lastAction = this.lastActions.get(tabId),
      prompt = events.passkeyPrompt();
    return (document?: DocumentState) => pageState(capturedAt, network, lastAction, document, prompt);
  }

  /**
   * Isolated-world observation reads (screenshot-capture.ts) use the tab's
   * long-lived CDP session, so Chrome reuses one private world per document, or a
   * short-lived session if that one could not attach or has detached.
   */
  private async observationSession<T>(page: Page, read: (cdp: CDPSession) => Promise<T>): Promise<T> {
    const events = this.events.get(page)!;
    return await this.guardRaw(page, "all", async () => {
      await events.ready;
      const held = events.session();
      if (held) return await read(held);
      const cdp = await page.context().newCDPSession(page);
      try {
        return await read(cdp);
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    });
  }

  /**
   * The main-frame document the tab shows (shownDocument, !800), or undefined when that cannot be
   * told in time: a crashed or closed tab, a session that went away, a renderer that does not answer.
   */
  private async documentShown(page: Page): Promise<string | undefined> {
    return await withTimeout(this.guardRaw(page, "all", () => shownDocument(page)), DOCUMENT_READ_TIMEOUT_MS).catch(() => undefined);
  }

  /**
   * Reload a crashed tab in place, as the user does after "Aw, Snap!" (tab-crash.ts): Playwright
   * fails every navigation in a page it saw crash, also once Chrome has reloaded the tab. Chrome's
   * browser process runs Page.reload, so a fresh session takes it while the renderer is gone. Like
   * Playwright's reload, it waits for the new document's DOMContentLoaded, here on the tab's
   * long-lived session, which Chrome connects to the new renderer. The page stays crashed for
   * Playwright; the tab info says so.
   */
  private async reloadCrashed(page: Page) {
    const events = this.events.get(page)!;
    const held = events.session()!;
    const before = page.url();
    let stop = () => {};
    const loaded = new Promise<void>((resolve, reject) => {
      let committed = false;
      const onNavigated = ({ frame }: { frame: { parentId?: string } }) => {
        if (!frame.parentId) committed = true;
      };
      const onContentLoaded = () => {
        if (committed) resolve();
      };
      // Same messages, and so the same classification, as Playwright's calls.
      const onEnd = () => reject(new Error(page.isClosed() ? "Target page, context or browser has been closed" : "Target crashed"));
      const timer = setTimeout(() => reject(new Error(`Timeout ${NAVIGATION_TIMEOUT_MS}ms exceeded while reloading the crashed tab.`)), NAVIGATION_TIMEOUT_MS);
      held.on("Page.frameNavigated", onNavigated);
      held.on("Page.domContentEventFired", onContentLoaded);
      const offCrash = events.onCrash(onEnd);
      page.once("close", onEnd);
      stop = () => {
        clearTimeout(timer);
        held.off("Page.frameNavigated", onNavigated);
        held.off("Page.domContentEventFired", onContentLoaded);
        offCrash();
        page.off("close", onEnd);
      };
    });
    loaded.catch(() => undefined);
    try {
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Page.reload");
      } finally {
        // Not awaited: Chrome holds the detach while the old renderer is gone.
        void cdp.detach().catch(() => undefined);
      }
      await loaded;
    } finally {
      stop();
    }
    return {
      tab: await this.tabInfo(page),
      navigation: { direction: "reload", before, url: page.url(), urlChanged: before !== page.url(), responseStatus: null },
      outcomeVerified: false,
    };
  }

  /**
   * Back or forward (!783). A page that Chrome restores from its back/forward cache is done when
   * it commits: it fired DOMContentLoaded before it was cached and fires none again
   * (back-forward-cache.ts). A page that loads again is waited for until DOMContentLoaded, as
   * before. An entry with the page URL of the current one is most likely one that a frame's own
   * navigation made, which navigates that frame only: it is done when a frame commits it
   * (frame-history.ts, !796). Undefined when the tab has no history entry in that direction:
   * nothing was dispatched.
   */
  private async traverseHistory(page: Page, delta: -1 | 1, timeout = NAVIGATION_TIMEOUT_MS, expired?: Promise<never>) {
    const deadline = Date.now() + timeout;
    // The entry that Playwright's goBack and goForward look up too; Chrome's browser process answers.
    const session = this.events.get(page)!.session();
    const history = await session?.send("Page.getNavigationHistory").catch(() => undefined);
    const entry = history?.entries[history.currentIndex + delta];
    if (history && !entry) return undefined;
    const since = commitsHeard(page);
    if (session && history && entry && entry.url === history.entries[history.currentIndex]?.url) {
      const traversed = await traverseToEntry(page, session, entry.id, timeout, expired);
      if (traversed.frame === "child") return { response: null, restoredFromCache: false, frame: traversed.frame };
      await waitForLoadState(page, "domcontentloaded", Math.max(1, deadline - Date.now()), since);
      return { response: traversed.response, restoredFromCache: restoredFromCache(page, since), frame: traversed.frame };
    }
    const options = { timeout, waitUntil: "commit" as const };
    const response = await (delta < 0 ? page.goBack(options) : page.goForward(options));
    await waitForLoadState(page, "domcontentloaded", Math.max(1, deadline - Date.now()), since);
    return { response, restoredFromCache: restoredFromCache(page, since), frame: "main" as const };
  }

  /**
   * Raw CDP work bypasses the protections of Playwright's own calls, so restore
   * them here. It fails at once when the tab has crashed or closed and settles
   * when that happens meanwhile: Chrome queues commands to a crashed renderer
   * until reload, which would otherwise hold the operation until the relay
   * deadline quarantines it. Other failures of a live tab are reported as a
   * replaced document (context_destroyed), never as a closed tab, which would
   * retire a live tab ID: Chrome can answer a read pending while a navigation
   * commits into a new frame host with "Target closed". "all" rewrites every such failure,
   * as Playwright rewrote evaluation errors; "closed" only those, leaving Chrome's
   * other capture errors as they were. Runtime-decided failures keep their message.
   */
  private async guardRaw<T>(page: Page, rewrite: "all" | "closed", work: () => Promise<T>): Promise<T> {
    const events = this.events.get(page)!;
    // Same messages, and so the same classification, as Playwright's calls on a
    // closed or crashed page.
    const ended = () =>
      page.isClosed() ? new Error("Target page, context or browser has been closed") : events.crashed ? new Error("Target crashed") : undefined;
    const early = ended();
    if (early) throw early;
    let stop = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      const onEnd = () => reject(ended() ?? new Error("Target page, context or browser has been closed"));
      const offCrash = events.onCrash(onEnd);
      page.once("close", onEnd);
      stop = () => {
        offCrash();
        page.off("close", onEnd);
      };
    });
    interrupted.catch(() => undefined);
    try {
      return await Promise.race([work(), interrupted]);
    } catch (error) {
      const end = ended();
      if (end) throw end;
      if (error instanceof ObservationError || page.context().browser()?.isConnected() === false) throw error;
      const message = error instanceof Error ? error.message : "";
      if (rewrite === "closed" && !/Target closed|Session closed|detached|has been closed/i.test(message)) throw error;
      // The original error is kept only as the cause; no page-derived text is classified.
      throw new Error(`Execution context was destroyed (${rewrite === "all" ? "isolated observation read" : "screenshot capture"})`, { cause: error });
    } finally {
      stop();
    }
  }

  closeUploads(): void {
    for (const { tabState } of this.contexts.values()) tabState.suspend();
    this.uploads.close();
  }

  /** The tab an operation addresses, checked before anything is dispatched: a failure here is a definite refusal (!729). */
  private async addressedTab(action: BrowserAction, input: Record<string, unknown>) {
    try {
      const page = typeof input.tabId === "string" ? this.page(input.tabId) : undefined;
      if (page && action !== "close_tab") await this.guardPage?.(page);
      const events = page ? this.events.get(page)! : undefined;
      await events?.ready;
      return { page, events };
    } catch (error) {
      throw notDispatchedFault(error);
    }
  }

  async execute(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext = {}): Promise<unknown> {
    try {
      input = preflightBrowserInput(action, input);
    } catch (error) {
      throw invalidInput(problemOf(error));
    }
    await Promise.all(this.initialization.values());
    if (action === "batch") return await this.batch(input, execution);
    const { page, events } = await this.addressedTab(action, input);
    // Before the dialog check: a crash ends the page's dialogs, and Playwright's page with them.
    if (page) this.assertCrashAllows(page, action, input);
    if (events?.activeDialog() && !["events", "diagnostics", "handle_dialog", "cancel_transfer"].includes(action)) {
      // An HTTP sign-in holds a navigation: the agent answers or dismisses it, or hands the tab over (!799).
      const httpAuth = events.javascriptDialogOpen() ? null : events.httpAuthPrompt();
      return {
        tabId: input.tabId,
        dispatch: { status: "not_dispatched", code: "dialog_blocking" },
        dialog: events.activeDialog(),
        ...(httpAuth ? { httpAuth, recovery: HTTP_AUTH_RECOVERY } : { recovery: "Handle this dialog explicitly within the user's authorized task." }),
      };
    }
    const passkeyPrompt = events?.passkeyPrompt();
    if (passkeyPrompt && PASSKEY_BLOCKED_OPERATIONS.has(action))
      return {
        tabId: input.tabId,
        dispatch: { status: "not_dispatched", code: "passkey_prompt_open" },
        passkeyPrompt,
        recovery: PASSKEY_PROMPT_RECOVERY,
      };
    // The main frame loads another page (!845): Chrome answers no read of the page the tab still shows
    // until that page commits, so these would wait for it instead of reading or acting on that page.
    if (page && events && readsDocument(action, input, this.cursor.has(String(input.tabId)))) {
      const loading = await events.loadingPage();
      if (loading) throw refusal("navigation_loading", NAVIGATION_LOADING_RECOVERY, { pendingNavigation: loading });
    }
    // From an agent's first action in a tab, before it runs, every frame of the documents the tab
    // loads reports its WebMCP tools (!785). Not while a dialog holds the page, which would hold
    // the watch too, nor in a tab whose renderer crashed: Chrome holds its commands.
    const crash = events?.crash();
    if (page && action !== "close_tab" && !events?.activeDialog() && (!crash || crash === "frame"))
      await this.webmcp.get(page)?.watch(WEBMCP_WATCH_WAIT_MS);
    let observation = parseObservation(input.observe);
    const previous = this.observations.get(String(input.tabId));
    const previousTabs = new Set(this.pages.keys());
    // lastAction records only actions the runtime admitted for dispatch: the
    // point after which the relay reports a failure as an unknown outcome.
    // Refusals (dialog, pending action), stale screenshot coordinates and other
    // rejections before that point leave it unchanged.
    let admitted = false;
    const dispatchExecution: BrowserExecutionContext = {
      ...execution,
      beforeDispatch: () => {
        execution.beforeDispatch?.();
        admitted = true;
      },
    };
    const invoke = () => this.dispatch(action, input, dispatchExecution);
    const guarded =
      events &&
      (observedActions.has(action) || ["run_js", "upload_attach", "close_tab", "clipboard", "present"].includes(action)) &&
      action !== "handle_dialog";
    const recordAction = () => {
      // A script declared intent read changes nothing in the page by the agent's own account (!738).
      if (action === "run_js" && input.intent === "read") return;
      if (admitted && typeof input.tabId === "string" && PAGE_EFFECT_OPERATIONS.has(action)) this.noteAction(input.tabId, action);
    };
    let result: Record<string, unknown>;
    try {
      result = (await (guarded ? events.run(execution.operationId ?? crypto.randomUUID(), invoke) : invoke())) as Record<string, unknown>;
    } catch (error) {
      // Nothing reached the page before admission (!729): whatever failed then,
      // such as a document read for screenshot coordinates, is a definite refusal.
      if (!admitted) throw notDispatchedFault(error);
      // An admitted attempt that failed may still have changed the page; a
      // refusal made after admission (a stale ref, a target that is not a form
      // field) sent nothing to it.
      if (!(error instanceof RuntimeFault && error.beforeDispatch)) recordAction();
      throw error;
    }
    // An action that opened a passkey prompt (a "Sign in with a passkey" button) says so at once,
    // unless Chrome rejected the request right away without showing a prompt.
    const promptAfter = action !== "events" && page && !page.isClosed() ? await events?.settledPasskeyPrompt(PASSKEY_BLOCKED_OPERATIONS.has(action)) : undefined;
    if (promptAfter && result && typeof result === "object" && !("passkeyPrompt" in result))
      result = { ...result, passkeyPrompt: promptAfter, passkeyRecovery: PASSKEY_PROMPT_RECOVERY };
    const notDispatched = result.invoked === false || result.dispatched === false || result.selected === false || result.handled === false;
    if (!notDispatched && (result.dispatch as { status?: unknown } | undefined)?.status !== "not_dispatched") recordAction();
    if (action === "open_tab") {
      const opened = (result.tab as { tabId?: unknown } | undefined)?.tabId;
      if (typeof opened === "string") this.noteAction(opened, action);
    }
    if(page&&!page.isClosed())await this.guardPage?.(page);
    // Without observe, a WebMCP call that ran gets a summary observation unless the site annotates
    // its tool readOnly (!737). The annotation only spares the observation; it is never a permission.
    if (action === "webmcp_call" && page) {
      const readOnly = this.webmcp.get(page)!.annotatedReadOnly(result.invocationId);
      if (input.observe === undefined) observation = result.invoked === true && !readOnly ? parseObservation({ mode: "summary" }) : undefined;
    }
    if (!observation || !page || page.isClosed()) return result;
    const uncertain = result.status === "unknown";
    const dispatch = result.dispatch ?? { status: uncertain ? "unknown" : notDispatched ? "not_dispatched" : "completed" };
    const succeeded = !notDispatched && !uncertain && result.status !== "Error" && result.status !== "Canceled";
    if (events?.activeDialog() || events?.pendingAction())
      return { ...result, observation: { available: false, dialog: events.activeDialog(), pendingAction: events.pendingAction() } };
    let expected: unknown;
    if (input.expect) {
      try {
        // With the tab's frames drawn, like browser_wait_for (!795).
        expected = await withFramesDrawn(page, () => waitForBrowserCondition(page, parseWaitInput(input.expect as Record<string, unknown>), this.events.get(page)));
      } catch {
        expected = { matched: false, code: "observation_unavailable" };
      }
    }
    // The main frame loads another page, still (!842, !845), such as one the action opened: until it
    // commits, the tab answers no read of its outline, which would hold the result for the read's
    // whole time and then fail.
    if (await events?.loadingPage())
      return {
        ...result,
        dispatch,
        expected,
        outcomeVerified: succeeded && (expected as any)?.matched === true,
        observation: { available: false, navigationLoading: true },
      };
    try {
      // The observation reads the whole document at maxChars. That read also keeps the outline at the
      // baseline's width (read_page), which a summary compares with the tab's previous one at that width
      // whatever maxChars is; maxChars bounds only the lines it reports (!737). It used to compare an
      // outline clipped to maxChars and carry that hidden capture's completeness, so a long page that
      // did not change came back as empty text marked as clipped.
      const snapshot = (await this.dispatch("read_page", { tabId: input.tabId, maxChars: observation.maxChars }, execution)) as Record<string, any>;
      await Promise.all(this.initialization.values());
      const newTabIds = [...this.pages.keys()].filter((id) => !previousTabs.has(id));
      // The previous outline counts only while the tab shows the document it was read from (!800). After
      // the tab showed another (a navigation, a reload, a back/forward step, also one this action made),
      // a diff would report the previous page's lines as removed and the whole page as changed: the
      // observation is then the whole outline, as for a tab never read.
      const current = this.outlines.get(snapshot);
      const baseline = previous && current && previous.document === current.document ? previous : undefined;
      if (observation.mode === "summary" && baseline && current) {
        const { changed: changedLines, removed: removedLines } = compareOutlines(baseline, current);
        const compared = current.clipped;
        const text = joinLines(changedLines, observation.maxChars);
        const removed = joinLines(removedLines, observation.maxChars - text.text.length, false);
        const notes = [
          ...(changedLines.length || removedLines.length ? [] : ["No outline lines changed since the previous observation of this tab."]),
          ...(text.clipped || removed.clipped
            ? [`Output limited to ${observation.maxChars} characters; changedLines and removedLines count every line. Read the page for the rest.`]
            : []),
          ...(compared
            ? [`The outline is longer than ${OBSERVATION_BASELINE_CHARS} characters and only those were compared: read the page with scope or query for changes after them.`]
            : []),
        ];
        return {
          ...result,
          dispatch,
          expected,
          outcomeVerified: succeeded && (expected as any)?.matched === true,
          observation: {
            available: true,
            mode: observation.mode,
            baselineAvailable: true,
            url: snapshot.url,
            title: snapshot.title,
            text: text.text,
            removed: removed.text,
            changedLines: changedLines.length,
            removedLines: removedLines.length,
            characterLimited: text.clipped || removed.clipped,
            ...(compared ? { comparedChars: OBSERVATION_BASELINE_CHARS } : {}),
            ...(notes.length ? { note: notes.join(" ") } : {}),
            pageState: snapshot.pageState,
            newTabIds,
            untrusted: true,
          },
        };
      }
      const text = String(snapshot.text ?? "");
      return {
        ...result,
        dispatch,
        expected,
        outcomeVerified: succeeded && (expected as any)?.matched === true,
        observation: {
          ...snapshot,
          available: !snapshot.code,
          text,
          mode: observation.mode,
          baselineAvailable: !!baseline,
          // The previous outline's lines that are gone, compared as a summary compares them, at the
          // baseline's width and not with this outline cut at maxChars, whose lines past the cut are
          // still on the page (!804); whole lines, in what remains of maxChars. A failed capture
          // (snapshot.code) keeps no outline: nothing in it can be said to be removed.
          removed: baseline && current ? joinLines(compareOutlines(baseline, current).removed, observation.maxChars - text.length, false).text : "",
          newTabIds,
          untrusted: true,
        },
      };
    } catch {
      return {
        ...result,
        dispatch,
        expected,
        outcomeVerified: succeeded && (expected as any)?.matched === true,
        observation: { available: false, code: "observation_unavailable" },
        recovery: BROWSER_RECOVERY,
      };
    }
  }

  private async batch(input: Record<string, unknown>, execution: BrowserExecutionContext) {
    const steps = input.steps as { action: BrowserAction; input: Record<string, unknown> }[],
      results: unknown[] = [];
    const deadline = Date.now() + Number(input.budgetMs ?? 30000);
    for (const [index, step] of steps.entries()) {
      if (Date.now() >= deadline) return { results, stoppedAt: index, code: "batch_budget_exhausted", remaining: steps.length - index };
      // A step that cannot finish within the budget does not start: a sleep, a wait_for pause, and
      // a networkQuietMs wait, whose timeout must exceed its quiet time.
      const needs =
        (step.action as string) === "sleep"
          ? Number(step.input.ms)
          : step.action === "wait_for" && step.input.time != null
            ? Math.min(Number(step.input.time) * 1000, Number(step.input.timeoutMs ?? Infinity))
            : step.action === "wait_for" && step.input.networkQuietMs != null
              ? Number(step.input.networkQuietMs) + 100
              : 0;
      if (needs && Date.now() + needs > deadline) return { results, stoppedAt: index, code: "batch_budget_exhausted", remaining: steps.length - index };
      if ((step.action as string) === "sleep") {
        const ms = Number(step.input.ms);
        await new Promise(resolve => setTimeout(resolve, ms));
        results.push({ index, action: "sleep", result: { slept: ms } });
        continue;
      }
      try {
        const remaining = Math.max(500, deadline - Date.now());
        const args = {
          ...step.input,
          tabId: input.tabId,
          ...(step.action === "wait_for" ? { timeoutMs: Math.min(remaining, Number(step.input.timeoutMs ?? 10000)) } : {}),
        };
        const result = (await this.execute(step.action, args, {
          ...execution,
          operationId: `${execution.operationId ?? "batch"}:${index}`,
        })) as any;
        results.push({ index, action: step.action, result });
        if (
          result?.matched === false ||
          result?.expected?.matched === false ||
          (result?.dispatch && result.dispatch.status !== "completed") ||
          result?.code ||
          result?.observation?.available === false
        )
          return { results, stoppedAt: index, remaining: steps.length - index - 1, code: "batch_step_stopped", retrySafe: false };
      } catch (error) {
        // Refused before this step dispatched (the user took control of the tab, the request expired):
        // the first step means nothing ran at all; a later one means the earlier steps did and this one did not.
        if (error instanceof RuntimeFault && error.beforeDispatch) {
          if (index === 0) throw error;
          const refused = failureFor(error, step.action, execution.operationId ?? crypto.randomUUID(), 'batch_step');
          return {
            results: [...results, { index, action: step.action, status: "not_dispatched", ...refused.result, code: refused.error.code }],
            stoppedAt: index,
            remaining: steps.length - index,
            code: "batch_step_stopped",
            retrySafe: false,
            recovery: refused.result.recovery,
          };
        }
        const failure = failureFor(error,step.action,execution.operationId ?? crypto.randomUUID(),'batch_step');
        return {
          results: [...results, { index, action: step.action, status: "unknown", ...failure.result, code:failure.error.code }],
          stoppedAt: index,
          remaining: steps.length - index - 1,
          status: "unknown",
          retrySafe: false,
          code: "batch_outcome_uncertain",
          recovery: failure.result.recovery,
        };
      }
    }
    return { results, completed: true, outcomeVerified: false };
  }

  private async dispatch(action: BrowserAction, input: Record<string, unknown>, execution: BrowserExecutionContext): Promise<unknown> {
    if(typeof input.tabId==='string'&&action!=='close_tab')await this.guardPage?.(this.page(input.tabId));
    // All asynchronous page preflight above must settle before admission is
    // rechecked. A queued request may have expired/navigated during that wait.
    if(typeof input.tabId!=='string')execution.beforeDispatch?.();
    if (action === "upload_abort") {
      this.uploads.abort(input.uploadId as string, input.tabId as string);
      return { aborted: true };
    }
    if (action === "list_tabs") return { tabs: await this.listTabs() };
    if (action === "list_downloads") return { downloads: await this.listDownloads() };
    if (action === "get_download") return await this.getDownloadChunk(input);
    if (action === "open_tab") {
      const page = await this.openTabIn(execution.openIn ?? this.context, input.disposition === "window");
      this.track(page);
      // Watched before its first navigation, the tab reports the WebMCP tools of every frame (!785).
      await Promise.all([this.initialization.get(page), this.webmcp.get(page)?.watch(WEBMCP_WATCH_WAIT_MS)]);
      await this.entryOf(page).tabState.update(page, {
        ownerSessionId: execution.sessionId,
        retention: input.retention === "temporary" ? "temporary" : "retained",
      });
      // Ownership must precede navigation: a URL that starts a download
      // belongs to the session that opened the tab, not to every session.
      execution.onTabOpened?.(this.ids.get(page)!);
      const url = typeof input.url === "string" ? input.url : "about:blank";
      if (url !== "about:blank") {
        const events = this.events.get(page)!;
        await events.ready;
        let result: unknown;
        try {
          result = await events.run(execution.operationId ?? crypto.randomUUID(), async () => {
            const settled = await this.gotoSettled(page, url);
            await this.guardPage?.(page);
            return { tab: await this.tabInfo(page), ...settled };
          });
        } catch (error) {
          // The tab exists whatever its first navigation did (!793): the failure carries it, so the
          // server registers it as the opening session's, with the retention it asked for.
          const tab = page.isClosed() ? undefined : await this.tabInfo(page).catch(() => undefined);
          throw tab ? openedTabFault(error, tab) : error;
        }
        return { tab: await this.tabInfo(page), ...(result as Record<string, unknown>) };
      }
      return { tab: await this.tabInfo(page) };
    }
    const page = this.page(input.tabId);
    const tabId = input.tabId as string;
    if (input.screenshotId !== undefined) {
      const transform = this.screenshots.get(tabId);
      if (!transform || transform.id !== input.screenshotId) throw staleScreenshot();
      input = { ...input, screenshot: { id: transform.id, width: transform.width, height: transform.height } };
      delete input.screenshotId;
    }
    if (input.screenshot !== undefined) {
      const request = input.screenshot as { id: string; width: number; height: number };
      const transform = this.screenshots.get(tabId);
      if (!transform || transform.id !== request.id) throw staleScreenshot();
      const current = (await this.observationSession(page, readViewportGeometry)).state;
      const map = (point: any) => screenshotPoint(transform, current, request, point);
      input = { ...input, ...(input.from ? { from: map(input.from), to: map(input.to) } : map({ x: Number(input.x), y: Number(input.y) })) };
      delete input.screenshot;
    }
    execution.beforeDispatch?.();
    if (!["screenshot", "read_page", "inspect", "events", "diagnostics", "capabilities"].includes(action)) this.screenshots.delete(tabId);

    if (action === "mouse_click" || action === "keyboard") {
      const expectation = parseNavigationExpectation(input.expectNavigation);
      if (expectation) {
        const { expectNavigation: _expectation, ...dispatchInput } = input;
        // Its timeoutMs does not run while a dialog holds the tab, as an open_tab's or navigate's
        // navigation deadline does not (!841).
        const events = this.events.get(page);
        const observation = observeNavigation(page, expectation, events);
        try {
          const dispatched = (await this.dispatch(action, dispatchInput, execution)) as Record<string, unknown>;
          const navigation = await observation.result;
          // A dialog nobody answered still holds the expected navigation: the action ends as
          // unknown (dialog_unanswered), as a navigation that dialog holds does (!838).
          if (navigation.code === "dialog_unanswered") {
            events?.markUnanswered();
            throw new Error(`Timeout ${expectation.timeoutMs + DIALOG_WAIT_MS}ms exceeded while a dialog held the expected navigation.`);
          }
          // navigation says whether the page came within timeoutMs, in place of the click's own note;
          // navigationLoading stays while the main frame still loads it (!842, !845).
          const { navigationLoading, note: _note, ...made } = dispatched;
          if (navigationLoading !== true) return { ...dispatched, navigation };
          return { ...made, ...(!navigation.matched && events?.navigationLoading() ? { navigationLoading } : {}), navigation };
        } finally {
          observation.dispose();
        }
      }
    }
    switch (action) {
      case "capabilities": {
        const webmcp = await this.webmcp.get(page)!.list();
        return {
          tabId,
          observation: null,
          screenshot: { supported: null, requires: "Chrome screenshot and document geometry APIs" },
          runJs: { supported: null, requires: "An execution context exposed by Chrome" },
          batch: { maxSteps: 8, maxBudgetMs: 30000, adaptive: false, maxSleepMs: 5000 },
          diagnostics: true,
          dialogs: true,
          interaction: ["hover", "drag", "select_text", "edit_text"],
          navigation: ["back", "forward", "reload"],
          presentation: {
            modes: ["focus", "show", "hide"],
            requires: "Chrome window support; hide/show affect all tabs in the window",
            unsupportedReportedAtInvocation: true,
          },
          clipboard: {
            formats: ["text/plain"],
            scope: "system",
            requires: "Origin permission and browser focus; permissions are never auto-granted",
          },
          export: {
            supported: null,
            formats: ["text", "html", "pdf", "assets"],
            pdf: "Requires Chrome printToPDF",
            assets: "Only already observed, uncompressed image/font/CSS responses with a bounded Content-Length",
          },
          webmcp: webmcp.supported,
        };
      }
      case "events":
        return {
          tabId,
          ...(await this.events.get(page)!.waitQuery(input)),
          dialog: this.events.get(page)!.activeDialog(),
          passkeyPrompt: this.events.get(page)!.passkeyPrompt(),
          httpAuth: this.events.get(page)!.httpAuthPrompt(),
          pendingAction: this.events.get(page)!.pendingAction(),
        };
      case "diagnostics":
        return { tabId, ...this.events.get(page)!.query(input, true) };
      case "handle_dialog":
        return { tabId, ...(await this.events.get(page)!.handleDialog(input, "agent", { reveal: execution.revealHttpAuth })) };
      case "cancel_transfer":
        return { tabId, ...(await this.events.get(page)!.cancelTransfer(String(input.eventId))) };
      case "inspect":
        return { tabId, ...(await inspectElement(page, input)), pageState: this.observedAt(page, tabId)() };
      case "hover": {
        const { ref, match } = await this.actionRef(page, input);
        return { tabId, ref, ...(match ? { match } : {}), dispatched: true, ...(await withFramesDrawn(page, () => this.pointAtRef(page, tabId, ref, "hover", input))) };
      }
      case "drag":
        // Refs the page no longer has are refused before the drag begins.
        if (input.sourceRef !== undefined) for (const ref of [input.sourceRef, input.targetRef]) await this.liveRef(page, requireRef(ref));
        this.cursor.delete(tabId);
        return { tabId, ...(await withFramesDrawn(page, async () => (await this.dragInFrame(page, input)) ?? (await drag(page, input)))) };
      case "select_text": {
        const { ref, match } = await this.actionRef(page, input);
        return { tabId, ...(input.target !== undefined ? { ref, ...(match ? { match } : {}) } : {}), ...(await selectText(await this.liveRef(page, ref), input)) };
      }
      case "edit_text": {
        const { ref, match } = await this.actionRef(page, input);
        const resolved = input.target !== undefined ? { ref, ...(match ? { match } : {}) } : {};
        const target = await this.liveRef(page, ref);
        const text = String(input.text);
        let info: InputKind;
        try {
          info = await inputKind(target, REF_ACTION_TIMEOUT_MS);
        } catch (error) {
          throw await this.pointerFailure(error, target, ref, "edit_text");
        }
        if (input.mode === "replace") {
          // Each check runs before anything reaches the page.
          if (info.kind !== "text" && info.kind !== "contenteditable") throw notAFormField(ref, info);
          if (await this.coveredStandIn(target)) throw notAFormField(ref, info, true);
          try {
            await target.fill(text, { timeout: REF_ACTION_TIMEOUT_MS });
          } catch (error) {
            throw await this.pointerFailure(error, target, ref, "edit_text");
          }
          return { tabId, ...resolved, mode: input.mode, characters: text.length, dispatched: true };
        }
        // An EditContext (Monaco's input) takes typing although Playwright does
        // not count it as editable.
        const editable =
          info.kind === "editcontext"
            ? (await target.getAttribute("aria-readonly", { timeout: REF_ACTION_TIMEOUT_MS })) !== "true"
            : await target.isEditable({ timeout: REF_ACTION_TIMEOUT_MS }).catch(() => false);
        if (!editable)
          return {
            tabId,
            ...resolved,
            dispatched: false,
            code: "target_not_editable",
            recovery:
              "This element does not take text here. Use the textbox that does, as browser_read_page shows it, or click this element with browser_mouse_click and type with browser_keyboard_type if the page takes typing there, as a code editor does. Nothing was typed.",
          };
        await target.focus({ timeout: REF_ACTION_TIMEOUT_MS });
        const focused = await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined);
        if (input.mode === "type") await page.keyboard.type(text, { delay: 20 });
        else await page.keyboard.insertText(text);
        return { tabId, ...resolved, mode: input.mode, characters: text.length, dispatched: true, ...(focused?.editor ? { note: EDITOR_TYPING_RULES } : {}) };
      }
      case "history": {
        // Playwright fails every navigation in a page it saw crash; only a reload is admitted then.
        const crash = this.events.get(page)!.crash();
        if (crash) {
          // The tab can crash after admission; never turn back or forward into a reload.
          if (input.direction !== "reload" || !this.events.get(page)!.session()) throw tabCrashed(crash);
          return await this.reloadCrashed(page);
        }
        const before = page.url();
        const mark = this.events.get(page)!.frameDocumentMark();
        const traversed =
          input.direction === "reload"
            ? { response: await this.navigating(page, (timeout) => page.reload({ timeout, waitUntil: "domcontentloaded" })), restoredFromCache: undefined }
            : await this.navigating(page, (timeout, expired) => this.traverseHistory(page, input.direction === "back" ? -1 : 1, timeout, expired));
        // A page that loaded again, not one restored from the cache or a frame's own history entry.
        if (traversed && !traversed.restoredFromCache && !("frame" in traversed && traversed.frame === "child")) await this.framesSettled(page, mark);
        if (!traversed)
          return {
            tab: await this.tabInfo(page),
            navigation: { direction: input.direction, before, url: page.url(), urlChanged: before !== page.url(), responseStatus: null },
            dispatched: false,
            code: "no_history_entry",
            recovery: "The tab has no history entry in this direction, so nothing happened. Use browser_navigate to open a page.",
            outcomeVerified: false,
          };
        return {
          tab: await this.tabInfo(page),
          navigation: {
            direction: input.direction,
            before,
            url: page.url(),
            urlChanged: before !== page.url(),
            responseStatus: traversed.response?.status() ?? null,
            ...(traversed.restoredFromCache === undefined ? {} : { restoredFromCache: traversed.restoredFromCache }),
            // Back and forward: whether the entry navigated the page (main) or a frame in it (child, !796).
            ...("frame" in traversed ? { frame: traversed.frame } : {}),
          },
          outcomeVerified: false,
        };
      }
      case "present":
        return { tabId, ...(await present(page.context(), page, String(input.mode))) };
      case "tab_lifecycle": {
        const { tabState } = this.entryOf(page);
        const state = (await tabState.resolve(page)).state;
        if (!execution.sessionId || state.ownerSessionId !== execution.sessionId || state.retention === "user")
          return { tabId, changed: false, code: "not_session_created_tab" };
        if (input.mode === "cleanup") {
          if (state.retention !== "temporary") return { tabId, closed: false, code: "retained_tab" };
          await page.close();
          return { tabId, closed: true };
        }
        if (input.mode === "handoff" && input.preserveViewport !== true) await this.setViewport(page, tabId, null);
        const next = await tabState.update(page, {
          retention: input.mode === "handoff" ? "user" : input.mode === "temporary" ? "temporary" : "retained",
          ...(input.mode === "handoff"
            ? { ownerSessionId: undefined, ...(input.preserveViewport === true ? {} : { viewport: undefined }) }
            : {}),
        });
        return { changed: true, tabId, ...tabStateView(next) };
      }
      case "clipboard":
        return { tabId, ...(await clipboard(page, input)), scope: "system" };
      case "export_page": {
        const events = this.events.get(page)!;
        if (input.format === "assets" && !input.assetIds) return { tabId, assets: events.listAssets(), observedOnly: true };
        const files: { filename: string; bytes: Buffer; mimeType: string }[] = [];
        if (input.format === "assets") {
          for (const id of input.assetIds as string[]) files.push({ filename: `asset-${id}`, ...(await events.assetBytes(id)) });
        } else {
          try {
            files.push(await exportDocument(page, String(input.format)));
          } catch {
            return {
              tabId,
              exported: false,
              supported: false,
              format: input.format,
              code: "document_export_unavailable",
              recovery:
                "This document could not be exported within the size limit in this format. Try text/HTML or the site's own export UI. PDF requires Chrome printToPDF support.",
            };
          }
        }
        if (files.reduce((n, f) => n + f.bytes.length, 0) > 20 * 1024 * 1024) return { tabId, exported: false, code: "export_too_large" };
        const exports = files.map((file) => {
          const target = this.availableDownloadPath(`${crypto.randomUUID()}-${file.filename}`);
          fs.writeFileSync(target, file.bytes, { flag: "wx", mode: 0o600 });
          return {
            downloadId: this.downloadId(path.basename(target)),
            filename: file.filename,
            size: file.bytes.length,
            mimeType: file.mimeType,
          };
        });
        return { tabId, exported: true, format: input.format, exports, ...(input.format === "pdf" ? {
          exportKind: "page_print", printMode: "css_print", contentCompleteness: "unverified",
          limitations: "PDF bytes were generated from the current page using Chrome print CSS, not a native document/message export. Nested scroll containers, lazy/unloaded content, collapsed sections, images, and application print styles may omit content; successful generation does not verify all source content.",
          guidance: "Inspect every PDF page for expected text and images. For an original message/document use the website's native download/export. If authorized, open the site's dedicated print view using its normal controls and export that tab; no print view, expansion, scrolling, or page modification is performed automatically.",
        } : {}) };
      }
      case "webmcp_list":
        return { tabId, ...(await this.webmcp.get(page)!.list()) };
      case "webmcp_call":
        return { tabId, ...(await this.webmcp.get(page)!.invoke(input)) };
      case "batch":
        throw new Error("Batches must enter through execute.");
      case "close_tab":
        await page.close();
        return { closed: true, tabId };
      case "navigate": {
        const settled = await this.gotoSettled(page, String(input.url));
        return { tab: await this.tabInfo(page), ...settled };
      }
      case "set_viewport": {
        let viewport: BrowserViewport | null;
        try {
          viewport = parseViewportInput(input);
        } catch (error) {
          throw invalidInput(problemOf(error));
        }
        const result = await this.setViewport(page, tabId, viewport);
        await this.entryOf(page).tabState.update(page, { viewport: viewport ?? undefined });
        return result;
      }
      case "read_page": {
        const request = parseSnapshotInput(input);
        // A whole-document read in the default view keeps the outline post-action summaries compare
        // with (!737, !740). A search, a scoped, framed, interactive or boxed read does not describe
        // the document, so it leaves that baseline as it was.
        const keepsBaseline = !request.query && !request.scope && !request.frames.length && !request.interactive && !request.boxes;
        // Which document the outline describes (!800), read before the capture and after it: when
        // another document committed in between, the outline is no document's baseline.
        const documentBefore = keepsBaseline ? await this.documentShown(page) : undefined;
        const capture = () =>
          passwordSafeAriaSnapshot(page, {
            mode: "ai",
            boxes: request.boxes,
            timeout: READ_PAGE_TIMEOUT_MS,
            scope: snapshotSelector(page, request.scope),
            query: snapshotSelector(page, request.query),
            frames: request.frames,
            scopeName: request.scope?.role ? undefined : request.scope?.name,
            scopeExact: request.scope?.exact ?? true,
            queryName: request.query?.role ? undefined : request.query?.name,
            exact: request.query?.exact ?? true,
          });
        let snapshot: Awaited<ReturnType<typeof passwordSafeAriaSnapshot>>;
        try {
          try {
            snapshot = await capture();
          } catch (error) {
            if (!isDestroyedContext(error instanceof Error ? error.message : String(error))) throw error;
            // Snapshots are read-only, so one retry after navigation is safe.
            await waitForLoadState(page, "domcontentloaded", 5_000).catch(() => undefined);
            snapshot = await capture();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/Timeout/i.test(message)) {
            throw new Error(
              `read_page timed out after ${READ_PAGE_TIMEOUT_MS}ms building the outline. Retry after the page settles. Depth only limits rendered output.`,
            );
          }
          // Selector errors can contain unmasked DOM previews. Return safe
          // recovery guidance without treating this read as a lost effect.
          const crash = this.events.get(page)!.crash();
          return {
            tabId,
            url: page.url(),
            text: "",
            complete: false,
            truncated: false,
            code: "snapshot_capture_failed",
            // A crashed cross-site frame fails outlines while it remains.
            ...(crash ? { crashed: crash } : {}),
            error: crash
              ? TAB_CRASH_RECOVERY[crash]
              : /unavailable|synchronous/i.test(message)
                ? "Password-safe snapshot APIs are unavailable. Update r5d-browser before retrying."
                : "Cannot capture this target. Check scope/query selectors and ensure each frames selector identifies exactly one loaded iframe; refresh the page observation if it changed.",
          };
        }
        const observed = this.observedAt(page, tabId);
        const documentAfter = keepsBaseline ? await this.documentShown(page) : undefined;
        const result = {
          tabId,
          url: page.url(),
          title: await page.title().catch(() => ""),
          ...renderSnapshot(showsRestoredDocument(page) ? { ...snapshot, restoredFromCache: true } : snapshot, request),
          // Sampled after the outline in an isolated world, where page scripts
          // cannot redefine these getters. A document that commits in between is
          // the one reported; a destroyed context omits the fields.
          pageState: observed(
            (await this.observationSession(page, (cdp) => evaluateIsolated(cdp, DOCUMENT_STATE_EXPRESSION)).catch(() => undefined)) as
              | DocumentState
              | undefined,
          ),
        };
        // The baseline, rendered at one width whatever this read rendered, with its document. It
        // replaces the previous one, also when the read cannot say which document it describes.
        if (keepsBaseline && !("code" in result)) {
          this.observations.delete(tabId);
          if (documentBefore !== undefined && documentBefore === documentAfter) {
            const reuse = request.depth === undefined && request.maxChars === OBSERVATION_BASELINE_CHARS;
            const outline = reuse ? result : renderSnapshot(snapshot, { ...parseSnapshotInput({}), maxChars: OBSERVATION_BASELINE_CHARS });
            const clipped = "completeness" in outline && outline.completeness.characterLimited;
            const kept: Outline = { text: outline.text, url: result.url, clipped, document: documentBefore };
            this.observations.set(tabId, kept);
            if (this.observations.size > 64) this.observations.delete(this.observations.keys().next().value!);
            this.outlines.set(result, kept);
          }
        }
        return result;
      }
      case "screenshot": {
        execution.screenshotStage?.('screenshot_geometry');
        // Before the capture, the font wait and the geometry read run in a private
        // isolated world, as Playwright's screenshots measure the viewport: page
        // scripts cannot replace innerWidth/innerHeight or document getters there,
        // so a page cannot size the capture or fail it. Nothing runs in the page
        // after Chrome captures the pixels.
        // Pending web fonts may briefly delay capture, as Playwright's screenshot
        // did, but never indefinitely. This read-only wait is the one renderer
        // promise abandoned on a timer: it has no effect that could be reported
        // as settled, and a stalled renderer still blocks the geometry read below.
        let fontTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.observationSession(page, (cdp) => evaluateIsolated(cdp, fontsReadyExpression(SCREENSHOT_FONT_WAIT_MS), true)).catch(() => undefined),
          new Promise<void>((resolve) => { fontTimer = setTimeout(resolve, SCREENSHOT_FONT_WAIT_MS); }),
        ]);
        clearTimeout(fontTimer);
        // An element (ref or selector) is found, scrolled into view and measured
        // before the geometry read, which then sees the scrolled page (!735).
        // The scroll waits for the element to hold still, and the capture for a
        // frame: both with the tab's frames drawn (!795).
        let box: ElementBox | undefined;
        if (input.ref !== undefined || input.selector !== undefined) {
          execution.screenshotStage?.('screenshot_target');
          box = await withFramesDrawn(page, () => this.screenshotElement(page, input));
          execution.screenshotStage?.('screenshot_geometry');
        }
        // Do not race other renderer promises against a timer: abandoning them
        // would falsely report settlement. The relay keeps unresolved work quarantined.
        const { state, document: documentState } = await this.observationSession(page, readViewportGeometry);
        // One region in one format: an element or crop as PNG, the viewport or full page as JPEG.
        let region: CaptureRegion, format: CaptureFormat, kind: string, extra: Record<string, unknown>;
        if (box) {
          const target = elementRegion(box, state);
          [region, format, kind, extra] = [target.region, SCREENSHOT_PNG, "element", target.element];
        } else if (input.crop) {
          const crop = input.crop as { x: number; y: number; width: number; height: number };
          if (crop.x + crop.width > state.width || crop.y + crop.height > state.height)
            throw refusal(
              "screenshot_crop_outside_viewport",
              "Pass a crop inside the viewport in its CSS pixels (x + width at most result.viewport.width, y + height at most result.viewport.height), or scroll first. Nothing was captured.",
              { viewport: { width: state.width, height: state.height } },
            );
          [region, format, kind, extra] = [{ kind: "viewport", x: crop.x, y: crop.y, width: crop.width, height: crop.height }, SCREENSHOT_PNG, "crop", {}];
        } else if (input.fullPage === true) {
          execution.screenshotStage?.('screenshot_metrics');
          // Isolated-world layout values, like Playwright's full-page size.
          const metrics = await this.observationSession(page, readDocumentSize);
          const width = Math.min(metrics.docWidth, MAX_FULL_PAGE_WIDTH);
          const height = Math.min(metrics.docHeight, MAX_FULL_PAGE_HEIGHT);
          const truncated = metrics.docHeight > MAX_FULL_PAGE_HEIGHT || metrics.docWidth > MAX_FULL_PAGE_WIDTH;
          // Same document rectangle and beyond-viewport decision as Playwright's fullPage.
          region = { kind: "document", x: 0, y: 0, width, height, fitsViewport: metrics.docWidth <= state.width && metrics.docHeight <= state.height };
          [format, kind, extra] = [SCREENSHOT_JPEG, "full-page", { fullPage: true, pageHeight: metrics.docHeight, truncated }];
        } else {
          const cursor = this.cursor.get(tabId);
          region = { kind: "viewport", x: 0, y: 0, width: state.width, height: state.height };
          [format, kind, extra] = [SCREENSHOT_JPEG, "viewport", { cursorX: cursor?.x, cursorY: cursor?.y, cursorKnown: cursor !== undefined }];
        }
        const mimeType = format.format === "jpeg" ? "image/jpeg" : "image/png";
        // Capture is bounded like Playwright's screenshot timeout and reports when
        // Chrome produced the pixels (screenshot-capture.ts).
        const shoot = (scale: CaptureScale) => {
          execution.screenshotStage?.('screenshot_capture');
          return withFramesDrawn(page, () =>
            captureScreenshot(page.context(), page, region, { ...format, scale }, SCREENSHOT_TIMEOUT_MS, (work) => this.guardRaw(page, "closed", work)),
          );
        };
        const deliver = screenshotDelivery(input);
        let result: Record<string, unknown> = {};
        let image: Awaited<ReturnType<typeof shoot>> | undefined;
        if (deliver !== "file") {
          // Chrome scales the image down so its longer side fits screenshotMaxEdge;
          // the transform keeps both the captured CSS region and the delivered size,
          // so screenshotId points map from the image the caller received.
          image = await shoot(deliveryScale(region.width, region.height, this.screenshotMaxEdge));
          // Chrome rounds the scaled size to the nearest pixel, so this holds.
          if (image.width > this.screenshotMaxEdge || image.height > this.screenshotMaxEdge) throw new ObservationError("The captured image exceeds the delivery bound.");
          // The server refuses larger images after the upload; say so now, with the way out.
          if (image.bytes.length > MAX_IMAGE_BYTES)
            throw new RuntimeFault("screenshot_image_too_large", SCREENSHOT_IMAGE_TOO_LARGE_RECOVERY, false, { size: image.bytes.length, maxBytes: MAX_IMAGE_BYTES }, true);
          const observed = this.observedAt(page, tabId, image.capturedAt);
          execution.screenshotStage?.('screenshot_encode');
          const transform: ScreenshotTransform = {
            id: crypto.randomUUID(),
            state,
            width: image.width,
            height: image.height,
            cssWidth: region.width,
            cssHeight: region.height,
            // Document CSS pixels: viewport regions are offset by the scroll position.
            originX: region.kind === "document" ? region.x : region.x + state.scrollX,
            originY: region.kind === "document" ? region.y : region.y + state.scrollY,
          };
          this.screenshots.set(tabId, transform);
          result = {
            base64: image.bytes.toString("base64"),
            mimeType,
            width: image.width,
            height: image.height,
            scale: Math.round(image.scale * 10_000) / 10_000,
            screenshotId: transform.id,
            screenshotTransform: transform,
            coordinateSpace: COORDINATE_SPACE,
            pageState: observed(documentState),
          };
        }
        if (deliver !== "image") {
          // A file at full resolution (!735): the tab's device pixels per CSS pixel,
          // scaled down only beyond the file bound. An image that already is that
          // (device pixels equal CSS pixels and nothing was scaled down) is reused.
          const full = image && Math.min(image.deviceScaleFactor, MAX_SCREENSHOT_FILE_DIMENSION / Math.max(region.width, region.height));
          const file = image && full !== undefined && Math.abs(full - image.scale) < 1e-6 ? image : await shoot({ device: true, maxEdge: MAX_SCREENSHOT_FILE_DIMENSION });
          if (file.width > MAX_SCREENSHOT_FILE_DIMENSION || file.height > MAX_SCREENSHOT_FILE_DIMENSION) throw new ObservationError("The captured file exceeds the file bound.");
          if (file.bytes.length > MAX_BLOB_BYTES)
            throw new RuntimeFault("screenshot_file_too_large", SCREENSHOT_FILE_TOO_LARGE_RECOVERY, false, { size: file.bytes.length, maxBytes: MAX_BLOB_BYTES }, true);
          execution.screenshotStage?.('screenshot_encode');
          result = {
            deliver,
            ...result,
            file: {
              name: `screenshot-${kind}-${fileStamp(file.capturedAt)}.${format.format === "jpeg" ? "jpg" : "png"}`,
              mimeType,
              width: file.width,
              height: file.height,
              scale: Math.round(file.scale * 10_000) / 10_000,
              capturedAt: new Date(file.capturedAt).toISOString(),
            },
            // The relay uploads these bytes as a screenshot_file blob; they never enter the result.
            fileBytes: file.bytes,
            ...(image ? {} : { pageState: this.observedAt(page, tabId, file.capturedAt)(documentState) }),
          };
        }
        return { ...result, ...extra };
      }
      case "move_mouse": {
        const x = Number(input.x);
        const y = Number(input.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw invalidInput("move_mouse requires numeric x and y coordinates.");
        this.cursor.delete(tabId);
        await withFramesDrawn(page, () =>
          this.atPoint(
            page,
            { x, y },
            async (target, local) => {
              await target.move(local);
            },
            () => page.mouse.move(x, y),
          ),
        );
        this.cursor.set(tabId, { x, y });
        return { tabId, x, y };
      }
      case "mouse_click": {
        const button = input.button === "middle" || input.button === "right" ? input.button : "left";
        const clickCount = input.clickCount === 2 ? 2 : 1;
        if (input.target !== undefined) {
          const { ref, match } = await this.actionRef(page, input);
          return { tabId, ref, ...(match ? { match } : {}), button, clickCount, ...(await withFramesDrawn(page, () => this.pointAtRef(page, tabId, ref, "click", input))) };
        }

        if (input.ref !== undefined) {
          if (input.x !== undefined || input.y !== undefined) throw new Error("mouse_click accepts ref or x/y, not both.");
          const ref = requireRef(input.ref);
          return { tabId, ref, button, clickCount, ...(await withFramesDrawn(page, () => this.pointAtRef(page, tabId, ref, "click", input))) };
        }
        if (input.x !== undefined || input.y !== undefined) {
          const x = Number(input.x);
          const y = Number(input.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("mouse_click by coordinates requires numeric x and y.");
          this.cursor.delete(tabId);
          await withFramesDrawn(page, () =>
            this.atPoint(
              page,
              { x, y },
              async (target, local) => {
                await target.click(local, button, clickCount);
                this.cursor.set(tabId, { x, y });
              },
              async () => {
                await page.mouse.move(x, y);
                this.cursor.set(tabId, { x, y });
                await page.mouse.click(x, y, { button, clickCount });
              },
            ),
          );
          return { tabId, x, y, button, clickCount };
        }
        const cursor = this.cursor.get(tabId);
        if (!cursor)
          throw refusal(
            "pointer_unknown",
            "Pass a ref or a target, or x/y: the center of a box from browser_read_page with boxes: true, or a point in a screenshot with its screenshotId. Nothing was clicked.",
          );
        await withFramesDrawn(page, () =>
          this.atPoint(
            page,
            cursor,
            (target, local) => target.click(local, button, clickCount),
            () => page.mouse.click(cursor.x, cursor.y, { button, clickCount }),
          ),
        );
        return { tabId, ...cursor, button };
      }
      case "scroll": {
        if (input.target !== undefined) {
          const { ref, match } = await this.actionRef(page, input);
          const locator = await this.liveRef(page, ref);
          try {
            await withFramesDrawn(page, () => locator.scrollIntoViewIfNeeded({ timeout: REF_ACTION_TIMEOUT_MS }));
          } catch (error) {
            throw await this.pointerFailure(error, locator, ref, "scroll");
          }
          // As for a ref: the content moved beneath the stationary mouse.
          return { tabId, ref, ...(match ? { match } : {}) };
        }

        if (input.ref !== undefined) {
          if (["direction", "amount", "x", "y"].some((key) => input[key] !== undefined))
            throw new Error("scroll accepts ref or wheel/pointer parameters, not both.");
          const ref = requireRef(input.ref);
          const locator = await this.liveRef(page, ref);
          try {
            await withFramesDrawn(page, () => locator.scrollIntoViewIfNeeded({ timeout: REF_ACTION_TIMEOUT_MS }));
          } catch (error) {
            throw await this.pointerFailure(error, locator, ref, "scroll");
          }
          // Scrolling moves content beneath the stationary synthetic mouse.
          // Keep its actual viewport coordinates; there was no mouse movement.
          return { tabId, ref };
        }
        const direction = input.direction;
        if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
          throw new Error('scroll requires ref, or direction "up", "down", "left", or "right".');
        }
        const amount = clampInt(input.amount, 1, 20_000, 600);
        let pointer: { x: number; y: number };
        if (input.x !== undefined || input.y !== undefined) {
          const x = Number(input.x);
          const y = Number(input.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("scroll requires numeric x and y when provided.");
          pointer = { x, y };
        } else {
          pointer =
            this.cursor.get(tabId) ??
            (await page.evaluate(() => ({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) })));
        }
        this.cursor.delete(tabId);
        const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
        const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
        await withFramesDrawn(page, () =>
          this.atPoint(
            page,
            pointer,
            async (target, local) => {
              await target.move(local);
              this.cursor.set(tabId, pointer);
              await target.wheel(local, deltaX, deltaY);
            },
            async () => {
              await page.mouse.move(pointer.x, pointer.y);
              this.cursor.set(tabId, pointer);
              await page.mouse.wheel(deltaX, deltaY);
            },
          ),
        );
        return { tabId, direction, amount, ...pointer };
      }
      case "wait_for": {
        const wait = parseWaitInput(input);
        // Runtime-local state only: a renderer that did not answer the wait
        // must not delay its result further. The tab's frames are drawn while it
        // waits, so what the page finishes in animation frames, such as a CSS
        // transition, ends as in a tab in front (!795).
        return { tabId, ...(await withFramesDrawn(page, () => waitForBrowserCondition(page, wait, this.events.get(page)))), pageState: this.observedAt(page, tabId)() };
      }
      case "upload_begin": {
        const target = parseUploadTarget(input);
        const locator = target.ref ? this.refLocator(page, target.ref) : target.selector ? page.locator(target.selector) : undefined;
        const element = target.chooserId
          ? this.events.get(page)!.chooser(target.chooserId)
          : await locator!.elementHandle({ timeout: REF_ACTION_TIMEOUT_MS }).catch((error) => {
              if (playwrightTimeout(error)) return null;
              throw error;
            });
        if (!element) throw uploadRefusal.notFound();
        try {
          const info = await element.evaluate((el) => ({
            fileInput: el instanceof HTMLInputElement && el.type === "file",
            directory: el instanceof Element && el.hasAttribute("webkitdirectory"),
            multiple: el instanceof Element && el.hasAttribute("multiple"),
          }));
          if (!info.fileInput || info.directory) throw uploadRefusal.notFileInput();
          if (Array.isArray(input.files) && input.files.length > 1 && !info.multiple) throw uploadRefusal.single(input.files.length);
          this.uploads.begin(input.uploadId as string, tabId, input.files, element);
          return { tabId, uploadId: input.uploadId };
        } catch (error) {
          await element.dispose().catch(() => undefined);
          throw error;
        }
      }
      case "upload_chunk":
        this.uploads.append(input.uploadId, tabId, input.index, input.offset, input.base64);
        return { tabId, uploadId: input.uploadId };
      case "upload_attach": {
        const upload = this.uploads.ready(input.uploadId, tabId, input.hashes);
        // Retain the original DOM node so a navigation/re-render cannot retarget this upload.
        if (!(await upload.target.evaluate((el) => el.isConnected && el instanceof HTMLInputElement && el.type === "file"))) throw uploadRefusal.changed();
        await upload.target.setInputFiles(upload.paths, { timeout: REF_ACTION_TIMEOUT_MS });
        this.uploads.attached(input.uploadId as string, tabId);
        return { tabId, files: upload.files };
      }
      case "form_input": {
        const { ref, match } = await this.actionRef(page, input);
        const provided = (["value", "values", "checked"] as const).filter((key) => input[key] !== undefined);
        if (provided.length !== 1) throw new Error("form_input requires exactly one of value, values, or checked.");
        const locator = await this.liveRef(page, ref);
        let info: InputKind;
        try {
          info = await inputKind(locator, REF_ACTION_TIMEOUT_MS);
        } catch (error) {
          throw await this.pointerFailure(error, locator, ref, "form_input");
        }
        const kind = info.kind === "select" && info.multiple ? "multiselect" : info.kind;
        // What a click for checked reports of its own (setCheckedAtRef).
        let clicked: Record<string, unknown> = {};
        // Each check below runs before anything reaches the page (!763).
        const expectField = (field: "value" | "values" | "checked") => {
          if (provided[0] !== field)
            throw refusal("invalid_browser_input", `This element (kind ${kind}) takes ${field}, not ${provided[0]}: pass ${field} instead. Nothing was changed.`, { ref, kind, tag: info.tag });
        };
        const matchOption = (options: { value: string; label: string }[], entry: string): string => {
          const match = options.find((option) => option.value === entry) ?? options.find((option) => option.label === entry.trim());
          if (!match)
            throw refusal(
              "option_not_found",
              "Pass the value or the label of one of the options in options (the first 20 of the select, page data). Nothing was changed.",
              { ref, options: options.slice(0, 20) },
            );
          return match.value;
        };
        try {
          switch (info.kind) {
            case "select": {
              if (!info.multiple) {
                expectField("value");
                await locator.selectOption(matchOption(info.options, input.value as string), { timeout: REF_ACTION_TIMEOUT_MS });
                break;
              }
              expectField("values");
              const entries = input.values;
              if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string")) {
                throw new Error("form_input values must be an array of strings.");
              }
              const options = info.options;
              await locator.selectOption(
                entries.map((entry) => matchOption(options, entry as string)),
                { timeout: REF_ACTION_TIMEOUT_MS },
              );
              break;
            }
            case "checkable":
              expectField("checked");
              clicked = await withFramesDrawn(page, () => this.setCheckedAtRef(page, tabId, locator, ref, input.checked === true));
              break;
            case "text":
            case "contenteditable":
              expectField("value");
              if (await this.coveredStandIn(locator)) throw notAFormField(ref, info, true);
              await locator.fill(input.value as string, { timeout: REF_ACTION_TIMEOUT_MS });
              break;
            default:
              throw notAFormField(ref, info);
          }
        } catch (error) {
          if (error instanceof RuntimeFault) throw error;
          throw await this.pointerFailure(error, locator, ref, "form_input");
        }
        return { tabId, ref, ...(match ? { match } : {}), kind, ...clicked };
      }
      case "keyboard": {
        const keys = Array.isArray(input.keys) ? input.keys : [];
        // Checked before the first key goes down, so a refusal presses nothing (!729).
        if (keys.some((key) => typeof key !== "string")) throw invalidInput("keyboard keys must all be strings.");
        const modifiers = Array.isArray(input.modifiers)
          ? input.modifiers.filter((value): value is string => typeof value === "string")
          : [];
        for (const modifier of modifiers) await page.keyboard.down(modifier);
        try {
          for (const key of keys) await page.keyboard.press(key as string);
        } finally {
          for (const modifier of modifiers.toReversed()) await page.keyboard.up(modifier);
        }
        return { tabId, keys, modifiers };
      }
      case "keyboard_type": {
        if (typeof input.text !== "string") throw invalidInput("keyboard_type requires text.");
        if (input.mode === "keys") {
          if (input.text.length > MAX_TYPED_KEYS_CHARS)
            throw invalidInput(
              `keyboard_type mode "keys" is limited to ${MAX_TYPED_KEYS_CHARS} characters per call; split the text or use the default insert mode.`,
            );
          const delay = clampInt(input.delayMs, 0, 100, 20);
          if (input.text.length * delay > MAX_TYPED_KEYS_TOTAL_MS)
            throw invalidInput(`text.length x delayMs must stay at or below ${MAX_TYPED_KEYS_TOTAL_MS}ms; lower delayMs or split the text.`);
        }
        // Where the text goes, as a person sees the caret (!763). Optional: it
        // never holds the typing.
        const focused = await withTimeout(page.evaluate(focusedElementInPage, NAME_CHARS), 1_000).catch(() => undefined);
        if (input.mode === "keys") await page.keyboard.type(input.text, { delay: clampInt(input.delayMs, 0, 100, 20) });
        else await page.keyboard.insertText(input.text);
        const note = typingNote(focused);
        return {
          tabId,
          characters: input.text.length,
          ...(input.mode === "keys" ? { mode: "keys" } : {}),
          ...(focused === undefined ? {} : { focused: focused && focusedView(focused) }),
          ...(note ? { note } : {}),
        };
      }
      case "run_js": {
        if (typeof input.code !== "string") throw new Error("run_js requires code.");
        type Artifact = { filename: string; content?: string; base64?: string; mimeType: string };
        let evaluated: { result?: unknown; artifacts: Artifact[]; failure?: string; exception?: ScriptException; document?: DocumentState };
        try {
          evaluated = (await page.evaluate(
            async ({ code, maxBytes, maxCount }) => {
              const artifacts: { filename: string; content?: string; base64?: string; mimeType: string }[] = [];
              let totalBytes = 0;
              // Passed into the wrapper below as an argument rather than assigned to window, so
              // page scripts can neither detect nor call it.
              const r5dCreateArtifact = (filename: unknown, content: unknown, mimeType?: unknown): string => {
                if (typeof filename !== "string" || !filename.trim()) {
                  throw new TypeError("r5dCreateArtifact(filename, content): filename must be a non-empty string.");
                }
                if (filename.length > 255 || /[\\/\\\\\x00-\x1f]/.test(filename)) throw new TypeError('Artifact filename must be a simple filename of at most 255 characters.');
                const text = typeof content === 'string';
                const bytes = text ? new TextEncoder().encode(content as string) : content instanceof ArrayBuffer ? new Uint8Array(content) : content instanceof Uint8Array ? content : undefined;
                if (!bytes) throw new TypeError('Artifact content must be a string, Uint8Array or ArrayBuffer; use await response.arrayBuffer() for binary documents.');
                const mime = mimeType === undefined ? (text ? 'text/plain' : 'application/octet-stream') : mimeType;
                if (typeof mime !== 'string' || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mime) || mime.length > 200) throw new TypeError('Artifact MIME must be a type/subtype without parameters.');
                if (artifacts.length >= maxCount) {
                  throw new RangeError(`r5dCreateArtifact: at most ${maxCount} artifacts can be created in one browser_run_js call.`);
                }
                totalBytes += bytes.byteLength;
                if (totalBytes > maxBytes) {
                  throw new RangeError(
                    `r5dCreateArtifact: artifact content exceeded the ${maxBytes} byte budget for one browser_run_js call.`,
                  );
                }
                if (text) artifacts.push({ filename, content: content as string, mimeType: mime });
                else {
                  // Binary encoding is only an internal transport detail, never tool text.
                  let encoded = '';
                  for (let offset = 0; offset < bytes.length; offset += 24576) encoded += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576)));
                  artifacts.push({ filename, base64: encoded, mimeType: mime });
                }
                return filename;
              };
              // Sampled when the script settles, for observation freshness metadata.
              // Defensive: a page may redefine these getters to throw or return
              // anything, which must neither fail the script nor carry page text.
              const documentState = () => {
                try {
                  const readyState: unknown = document.readyState, visibilityState: unknown = document.visibilityState;
                  return {
                    readyState: typeof readyState === "string" ? readyState.slice(0, 16) : undefined,
                    visibilityState: typeof visibilityState === "string" ? visibilityState.slice(0, 16) : undefined,
                  };
                } catch {
                  return undefined;
                }
              };
              try {
                const invoke = new Function("r5dCreateArtifact", `"use strict"; return (async () => {\n${code}\n})()`);
                const result = await invoke(r5dCreateArtifact);
                return { result, artifacts, document: documentState() };
              } catch (error) {
                // The script's own exception is returned as bounded, untrusted data so
                // agents can tell a typo from a page problem. The stack stays suppressed;
                // only the first location inside the submitted script is reported.
                const exception = (() => {
                  try {
                    const isError = error instanceof Error;
                    const rawName: unknown = isError ? error.name : typeof error;
                    const rawMessage: unknown = isError ? error.message : typeof error === 'string' ? error : (() => { try { return String(error); } catch { return ''; } })();
                    const name = typeof rawName === 'string' ? rawName.slice(0, 100) : 'Error';
                    const fullMessage = typeof rawMessage === 'string' ? rawMessage : '';
                    const message = fullMessage.slice(0, 500);
                    let line: number | undefined, column: number | undefined;
                    const stack: unknown = isError ? error.stack : undefined;
                    // new Function puts the first submitted line at line 4 of its source.
                    const match = typeof stack === 'string' ? /<anonymous>:(\d+):(\d+)/.exec(stack) : null;
                    if (match && Number(match[1]) > 3) { line = Number(match[1]) - 3; column = Number(match[2]); }
                    return { name, message, messageTruncated: fullMessage.length > 500, line, column };
                  } catch {
                    return undefined;
                  }
                })();
                return { artifacts, failure: 'script_exception', exception, document: documentState() };
              }
            },
            { code: input.code, maxBytes: MAX_RUN_JS_ARTIFACT_BYTES, maxCount: MAX_RUN_JS_ARTIFACT_COUNT },
          )) as { result?: unknown; artifacts: Artifact[]; failure?: string; exception?: ScriptException; document?: DocumentState };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isDestroyedContext(message)) {
            throw new Error(
              "The page navigated or reloaded while the script was running, destroying its JavaScript context. " +
                "The script was NOT retried because it may have side effects — if part of it ran (clicks, submits), " +
                "verify the page state with browser_read_page before repeating anything. Wait out navigations with " +
                "browser_wait_for, or restructure the script so navigation-triggering actions come last.",
            );
          }
          throw new Error(stripCallLog(message));
        }
        const observed = this.observedAt(page, tabId);
        // A script declared intent read fails like an observation: definitely, and safe to retry (!738).
        const read = input.intent === "read";
        const scriptException = evaluated.failure ? { ...evaluated.exception, url: page.url().slice(0, 2000), untrusted: true } : undefined;
        if (evaluated.failure && !evaluated.artifacts.length)
          throw new RuntimeFault(
            "script_exception",
            read
              ? READ_SCRIPT_RECOVERY
              : "Review the submitted script and the exception details (untrusted page data). Effects before the exception may have occurred; do not replay automatically.",
            false,
            { scriptException },
            read,
          );
        const serialized = JSON.stringify(evaluated.result);
        if (serialized && Buffer.byteLength(serialized) > MAX_RUN_JS_RESULT_BYTES) {
          throw new Error("Browser JavaScript result exceeded the 1 MiB limit.");
        }
        const partialFailure = evaluated.failure ? failureFor(new Error('Script exception'),'run_js',execution.operationId ?? crypto.randomUUID(),'execute',undefined,true,read) : undefined;
        // The request's intent and reason are the caller's own words: results do not repeat them (!738).
        return {
          tabId,
          result: evaluated.result,
          artifacts: evaluated.artifacts,
          failure: evaluated.failure,
          ...(scriptException ? { scriptException } : {}),
          ...(partialFailure
            ? read
              ? partialFailure.result
              : { ...partialFailure.result, status: "unknown", retrySafe: false, recovery: "The script failed after producing these artifacts. Prior effects may have occurred; do not replay automatically." }
            : {}),
          untrusted: true,
          outcomeVerified: false,
          pageState: observed(evaluated.document),
        };
      }
      default:
        throw new Error(`Unsupported browser operation: ${action satisfies never}`);
    }
  }
}
