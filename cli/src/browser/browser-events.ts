import type { CDPSession, Dialog, Download, ElementHandle, Page, Request, Response, WebError } from "playwright-core";
import { MAX_PASSKEY_REQUESTS, parsePasskeyReport, PASSKEY_PROMPT_RECOVERY, passkeyGuardSource, type PasskeyRequest } from "./passkey-guard";
import type { TabCrash } from "./tab-crash";
import { uploadRefusal } from "./upload-input";
import { followDocuments, pendingNavigation } from "./back-forward-cache";
import { HTTP_AUTH_RECOVERY, HttpAuthPrompts, type HttpAuthCredentials, type HttpAuthPrompt, type HttpAuthScheme } from "./http-auth";
import { signsInWithVault } from "../../../shared/http-auth";
import { diagnosticText, diagnosticUrl } from "./diagnostic-redaction";
import { boundStacks, consoleDiagnostic, pageErrorDiagnostic } from "./diagnostic-stacks";

/** Takeover viewers hear of a passkey prompt once its request stayed pending this long: Chrome rejects some at once, without a prompt. */
const PASSKEY_ANNOUNCE_MS = 300;
/** Longest wait for a cancelled passkey request to settle. */
const PASSKEY_CANCEL_MS = 2000;
/** Longest wait, after an input action, for the page's passkey reports to arrive. */
const PASSKEY_FLUSH_MS = 250;
/**
 * How long the page the tab shows may take to answer a trivial evaluation while the main frame
 * loads another page, before reads of it count as held by that navigation (loadingPage, !845).
 */
const LOADING_PROBE_MS = 300;
/** Isolated world the runtime cancels passkey requests from, so page scripts cannot intercept the cancellation. */
const PASSKEY_WORLD = "__browser_mcp_passkey__";

const CAPACITY = 200,
  RETENTION_MS = 10 * 60_000,
  // Bounds memory if Chrome never reports a request's end; long polls stay counted.
  MAX_INFLIGHT = 500,
  // Request starts and ends kept for networkQuietMs waits: enough for one wait of a busy page.
  MAX_ACTIVITY = 1000,
  // Frame document requests followed for framesSettled.
  MAX_FRAME_DOCUMENTS = 100;
/**
 * After a navigation reached DOMContentLoaded, how long it waits at most for the documents that
 * frames of the page's own origin began to load before then (framesSettled). On loopback,
 * such a frame's server answered 5-10 ms after the page's DOMContentLoaded (Chrome 157); a page
 * whose same-origin frame answers later than this takes this much longer than before.
 */
export const FRAME_DOCUMENT_SETTLE_MS = 50;
/** The origin of an http(s) URL; undefined for any other (opaque) one. */
function httpOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
type Event = { sequence: number; eventId: string; timestamp: string; kind: string; actionId?: string; [key: string]: unknown };
/** A request's raw URL, or "" when Playwright cannot report it. It never leaves the runtime unredacted. */
function requestUrl(request: Request): string {
  try {
    return request.url();
  } catch {
    return "";
  }
}
/** `unanswered`: its navigation reached the bound for a dialog nobody answered, which still holds it (!838). */
type Pending = { actionId: string; result: Promise<Record<string, unknown>>; settled: boolean; unanswered?: boolean };
/**
 * Longest an action's navigation waits for the answer to a dialog that holds it, an HTTP sign-in
 * or a JavaScript dialog (!838, !841): the navigation's own deadline (NavigationDeadline) does not
 * run while one is open. A navigation still held then ends the action as unknown
 * (dialog_unanswered); the dialog itself stays open.
 */
export const DIALOG_WAIT_MS = 10 * 60_000;
/** An action's navigation deadline (BrowserPageEvents.navigationDeadline), as its users see it. */
export type NavigationDeadlineHandle = { expired: Promise<never>; held(): boolean; wasHeld(): boolean; stop(): void };
/**
 * An action's navigation deadline, which runs only while no dialog holds the tab (!838): a
 * navigation that an HTTP sign-in or a JavaScript dialog holds waits for its answer, as a
 * person's would, instead of running out of time while the dialog is open. `expired` rejects, as
 * Playwright's own timeout does, once `ms` of such time passed.
 */
class NavigationDeadline {
  readonly expired: Promise<never>;
  private fail!: (error: Error) => void;
  private left: number;
  private since?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private heldOnce = false;
  constructor(
    private readonly ms: number,
    held: boolean,
    private readonly done: () => void,
  ) {
    this.left = ms;
    this.expired = new Promise<never>((_resolve, reject) => (this.fail = reject));
    // Nobody may wait for it any more when it runs out.
    this.expired.catch(() => undefined);
    this.update(held);
  }
  /** Pauses while a dialog holds the tab, runs again once none does. */
  update(held: boolean) {
    if (this.stopped) return;
    if (held) {
      this.heldOnce = true;
      if (this.since === undefined) return;
      this.left -= Date.now() - this.since;
      this.since = undefined;
      clearTimeout(this.timer);
    } else if (this.since === undefined) {
      this.since = Date.now();
      this.timer = setTimeout(() => {
        this.stop();
        this.fail(new Error(`Timeout ${this.ms}ms exceeded.`));
      }, Math.max(0, this.left));
    }
  }
  /** Whether a dialog holds the tab now, which pauses this deadline. */
  held() {
    return !this.stopped && this.since === undefined;
  }
  /** Whether a dialog held the tab for some of this deadline's time. */
  wasHeld() {
    return this.heldOnce;
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.done();
  }
}
/**
 * The network as a networkQuietMs wait sees it (Threadline !732): `quietMs` since the last start or
 * end of a counted request (at most since the wait began), `pending` counted requests in flight, and
 * those it does not wait for: `longLived` (event streams, requests open longer than longRequestMs)
 * and `ignored` (matched by ignoreUrls).
 */
export type NetworkQuiet = { quietMs: number; pending: number; longLived: number; ignored: number };
export type NetworkQuietOptions = { since: number; longRequestMs: number; ignore?: (url: string) => boolean };
type PasskeyState = {
  event: Event;
  request: PasskeyRequest;
  origin: string;
  requests: Map<string, PasskeyRequest>;
  announced: boolean;
  timer?: ReturnType<typeof setTimeout>;
  cancelledBy?: "agent" | "viewer";
};
/**
 * A dialog as takeover shows it to the user: a JavaScript dialog (page text; never logged), a
 * passkey prompt (`type` passkey, with the request kind and the tab's origin), or an HTTP sign-in
 * (`type` http_auth: the server's origin, its realm, the scheme, whether an iframe asks, and the
 * attempt, which counts rejected credentials).
 */
export type PageDialog = {
  type: string;
  message: string;
  defaultValue?: string;
  request?: PasskeyRequest;
  origin?: string;
  realm?: string;
  scheme?: HttpAuthScheme;
  frame?: "main" | "iframe";
  attempt?: number;
};
/** The passkey prompt Chrome shows for a tab, as tools and observations report it. */
export type PasskeyPrompt = { dialogId: string; type: "passkey"; request: PasskeyRequest; origin: string; state: "open"; openedAt: string };

/** Page-only diagnostics. Never collects headers, request bodies or response bodies.
 * Download/chooser handles stay local and are addressed by opaque event ids. */
export class BrowserPageEvents {
  private sequence = 0;
  private entries: Event[] = [];
  private listeners = new Set<() => void>();
  private changes = new Set<() => void>();
  private dialogListeners = new Set<(dialog: PageDialog | null) => void>();
  private requests = new WeakMap<Request, { started: number; url: string; actionId?: string }>();
  /**
   * In-flight requests of the current document and its frames; the value marks a
   * main-frame document navigation. Requests end on finish/failure, when their
   * frame detaches, or (except main-frame navigations) when a new main-frame
   * document commits.
   */
  private inflight = new Map<Request, boolean>();
  /**
   * Document requests of the page's frames (not the main frame's) that wait for their response, with
   * the load each belongs to: a sequence number, which a redirect keeps (framesSettled, !833).
   */
  private frameDocuments = new Map<Request, number>();
  private frameDocumentLoads = new WeakMap<Request, number>();
  private frameDocumentSequence = 0;
  private frameDocumentChecks = new Set<() => void>();
  private lastNetworkActivity?: number;
  /** Request starts and ends, oldest first, for networkQuietMs waits. Raw URLs never leave the runtime. */
  private activity: { at: number; url: string }[] = [];
  /** When the newest entry dropped from the bounded activity log happened. */
  private activityDroppedAt = 0;
  private choosers = new Map<string, { element: ElementHandle; event: Event; document: number }>();
  private downloads = new Map<string, Download>();
  private assets = new Map<string, { response: Response; size: number; mimeType: string; url: string; document: number }>();
  private dialog?: { value: Dialog; event: Event };
  private dialogOrigin?: string;
  /**
   * The passkey prompt (passkey-guard.ts): its pending requests by `<contextId>:<id>`, the dialog
   * event that represents them, and whether takeover viewers were told (see PASSKEY_ANNOUNCE_MS).
   */
  private passkey?: PasskeyState;
  /** Frames of the page's main-world execution contexts, to cancel a context's passkey requests from an isolated world. */
  private contextFrames = new Map<number, string>();
  private readonly passkeyBinding = `__bmcpPasskey${crypto.randomUUID().replaceAll("-", "")}`;
  private readonly passkeyCancel = `bmcp-passkey-cancel-${crypto.randomUUID()}`;
  private cdp?: CDPSession;
  private crashListeners = new Set<() => void>();
  /**
   * The tab's renderer crashed and has not been reloaded since. Chrome queues new
   * commands to it meanwhile, so raw CDP work must not wait for their replies.
   */
  crashed = false;
  /** The tab's renderer crashed at least once; Chrome may have reloaded the tab since. */
  private rendererCrashed = false;
  /**
   * Playwright reported a crash of this page: of the tab's renderer or of an out-of-process
   * frame's. It keeps the page crashed for good from then on, also after a reload (tab-crash.ts).
   */
  private pageCrashed = false;
  readonly ready: Promise<void>;
  private pending?: Pending;
  private currentAction?: string;
  private recentAction?: { id: string; at: number };
  /** The tab's HTTP sign-ins (http-auth.ts, !799): challenges Chrome holds a navigation for. */
  private readonly httpAuth: HttpAuthPrompts;
  /** The navigation deadlines of actions that run in the tab now, which an open dialog pauses (!838). */
  private readonly deadlines = new Set<NavigationDeadline>();
  document = 0;
  /**
   * `passkeyDetection` false (`--no-passkey-detection`) leaves the page's world untouched: no guard script, no passkey reports.
   * `holdHttpAuth` says whether the runtime answers a site's HTTP sign-in in this tab now, given
   * whether an agent's action runs there (or ran a moment ago); otherwise Chrome shows its prompt.
   */
  constructor(
    readonly page: Page,
    private readonly passkeyDetection = true,
    private readonly holdHttpAuth?: (acting: boolean) => boolean,
  ) {
    this.httpAuth = new HttpAuthPrompts({
      page,
      record: (kind, data) => this.record(kind, data),
      redact: diagnosticUrl,
      holds: () => !!this.holdHttpAuth?.(this.actionId() !== undefined),
      changed: (opened) => {
        // An action whose navigation the sign-in holds ends with http_auth_required.
        if (opened) for (const listener of this.listeners) listener();
        this.dialogChanged();
      },
    });
    this.ready = page
      .context()
      .newCDPSession(page)
      .then(async (cdp) => {
        this.cdp = cdp;
        // A detached session would fail every later read; callers then use a
        // short-lived one instead.
        cdp.on("close", () => {
          if (this.cdp === cdp) this.cdp = undefined;
        });
        // Chrome reports crashes and reloads to every attached session.
        // Playwright reports only a page's first crash and nothing on reload.
        cdp.on("Inspector.targetCrashed", () => this.setCrashed(true));
        cdp.on("Inspector.targetReloadedAfterCrash", () => this.setCrashed(false));
        cdp.on("Page.javascriptDialogOpening", ({ url }) => {
          this.dialogOrigin = this.origin(url);
          if (this.dialog) this.dialog.event.origin = this.dialogOrigin;
        });
        // A committed main-frame document replaces the previous one: Chrome
        // abandons its requests (long polls, event streams) without Playwright
        // reporting their end. Same-document navigations (pushState, hash) arrive
        // as Page.navigatedWithinDocument instead and keep the live requests.
        cdp.on("Page.frameNavigated", ({ frame }) => {
          if (frame.parentId) return;
          this.dropPreviousDocumentRequests();
          // A new document ends the previous one's passkey request (Chrome closes its prompt).
          this.closePasskey("navigated");
        });
        // How each main-frame document commits, for documents restored from the back/forward cache (!783).
        followDocuments(page, cdp);
        cdp.on("Page.javascriptDialogClosed", (event) => {
          this.dialogOrigin = undefined;
          const current = this.dialog;
          if (!current) return;
          current.event.state = event.result ? "accepted" : "dismissed";
          this.record("dialog", {
            dialogId: current.event.eventId,
            state: current.event.state,
            handledBy: current.event.handledBy ?? "browser",
            actionId: current.event.actionId,
          });
          this.dialog = undefined;
          this.dialogChanged();
        });
        // A modal can itself delay Page.enable. Do not prevent the dialog tools
        // from connecting while waiting for its acknowledgement.
        void cdp.send("Page.enable").catch(() => undefined);
        if (this.passkeyDetection) this.watchPasskeys(cdp);
        // The browser process answers this one: a new tab's first navigation waits for it, so
        // that its sign-in is reported too (!799).
        await this.httpAuth.watch(cdp);
      })
      .catch(() => undefined);
    // Playwright reports a crash of the tab's renderer and of an out-of-process frame's alike, and
    // can report it before the tab's session hears of it. Only that session tells them apart
    // (Inspector.targetCrashed above is the tab's own renderer); without it, assume the tab's.
    page.on("crash", () => {
      this.pageCrashed = true;
      if (!this.cdp) this.setCrashed(true);
    });
    // A logged Error's stack is structured into `stack`; positions are 1-based, as in DevTools.
    page.on("console", (m) => this.record("console", consoleDiagnostic(m.type(), m.text(), m.location())));
    // Page errors arrive through pageError(): the context's `weberror` carries the throw site,
    // which the page's own `pageerror` lacks (BrowserRuntime.addContext).
    page.on("request", (r) => {
      this.requests.set(r, { started: Date.now(), url: diagnosticUrl(r.url()), actionId: this.actionId() });
      this.inflight.set(r, this.isMainFrameNavigation(r));
      if (this.inflight.size > MAX_INFLIGHT) this.inflight.delete(this.inflight.keys().next().value!);
      if (this.isFrameNavigation(r)) this.frameDocumentStarted(r);
      this.lastNetworkActivity = Date.now();
      this.noteActivity(r, this.lastNetworkActivity);
    });
    page.on("requestfailed", (r) => {
      this.settleRequest(r);
      this.frameDocumentEnded(r);
      this.httpAuth.requestEnded(r, null);
      this.requestFinished(r, { failed: true, error: diagnosticText(r.failure()?.errorText ?? "request_failed") });
    });
    page.on("requestfinished", (r) => {
      this.settleRequest(r);
      this.frameDocumentEnded(r);
      void r
        .response()
        .then((response) => {
          this.requestFinished(r, { status: response?.status(), failed: (response?.status() ?? 0) >= 400 });
        })
        .catch(() => undefined);
    });
    page.on("response", (response) => {
      // A frame's document that got its response can no longer ask for a sign-in (framesSettled).
      this.frameDocumentEnded(response.request());
      // An answered sign-in learns its outcome from its navigation's response.
      this.httpAuth.requestEnded(response.request(), response.status());
      // Retain handles only. Explicit export is the sole place response bytes are read.
      const headers = response.headers(),
        size = Number(headers["content-length"]),
        mimeType = headers["content-type"] ?? "";
      if (
        !response.ok() ||
        (headers["content-encoding"] && headers["content-encoding"] !== "identity") ||
        !/^(image\/|font\/|text\/css)/i.test(mimeType) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 8 * 1024 * 1024
      )
        return;
      const id = crypto.randomUUID();
      this.assets.set(id, { response, size, mimeType, url: diagnosticUrl(response.url()), document: this.document });
      if (this.assets.size > 100) this.assets.delete(this.assets.keys().next().value!);
    });
    page.on("dialog", (value) => {
      const event = this.record("dialog", {
        type: value.type(),
        message: value.message().slice(0, 10000),
        origin: this.dialogOrigin ?? "unknown",
        state: "open",
      });
      this.dialog = { value, event };
      for (const listener of this.listeners) listener();
      this.dialogChanged();
    });
    page.on("filechooser", (chooser) => {
      const event = this.record("chooser", { multiple: chooser.isMultiple(), state: "open", document: this.document });
      this.choosers.set(event.eventId, { element: chooser.element(), event, document: this.document });
      if (this.choosers.size > 20) {
        const id = this.choosers.keys().next().value!;
        void this.choosers
          .get(id)!
          .element.dispose()
          .catch(() => undefined);
        this.choosers.delete(id);
      }
    });
    // Playwright reports no end for requests of a removed (for example cross-origin) frame.
    page.on("framedetached", () => {
      this.dropDetachedFrameRequests();
      this.dropDetachedFrameDocuments();
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      this.document++;
      this.assets.clear();
      this.clearChoosers();
      this.record("navigation", { url: diagnosticUrl(frame.url()), document: this.document });
    });
    page.once("close", () => {
      this.clearChoosers();
      this.assets.clear();
      this.downloads.clear();
      this.inflight.clear();
      this.frameDocuments.clear();
      for (const check of [...this.frameDocumentChecks]) check();
      this.activity = [];
      this.dialog = undefined;
      this.closePasskey("closed");
      // Closing the tab cancelled the navigations its sign-ins held.
      this.httpAuth.pageClosed();
      this.contextFrames.clear();
      this.dialogListeners.clear();
    });
  }
  /**
   * Follow the tab's passkey requests (passkey-guard.ts). Runtime must be enabled for the binding
   * to reach new documents; like Page.enable, nothing here waits for a modal page.
   */
  private watchPasskeys(cdp: CDPSession) {
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      const aux = context.auxData as { frameId?: unknown; isDefault?: unknown } | undefined;
      if (aux?.isDefault !== true || typeof aux.frameId !== "string") return;
      this.contextFrames.set(context.id, aux.frameId);
      if (this.contextFrames.size > 500) this.contextFrames.delete(this.contextFrames.keys().next().value!);
    });
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
      this.contextFrames.delete(executionContextId);
      // A removed or navigated frame takes its requests (and Chrome its prompt) with it.
      const current = this.passkey;
      if (!current) return;
      for (const key of [...current.requests.keys()]) if (key.startsWith(`${executionContextId}:`)) current.requests.delete(key);
      if (!current.requests.size) this.closePasskey("settled");
    });
    cdp.on("Runtime.executionContextsCleared", () => {
      this.contextFrames.clear();
      this.closePasskey("navigated");
    });
    cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name === this.passkeyBinding) this.passkeyReport(executionContextId, payload);
    });
    void cdp.send("Runtime.enable").catch(() => undefined);
    // The binding exists before the guard runs, in the current document (runImmediately) and every new one.
    void cdp.send("Runtime.addBinding", { name: this.passkeyBinding }).catch(() => undefined);
    void cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: passkeyGuardSource(this.passkeyBinding, this.passkeyCancel), runImmediately: true })
      .catch(() => undefined);
  }
  private passkeyReport(contextId: number, payload: string) {
    const report = parsePasskeyReport(payload);
    if (!report) return;
    const key = `${contextId}:${report.id}`;
    if (report.state === "closed") {
      const current = this.passkey;
      if (current?.requests.delete(key) && !current.requests.size) this.closePasskey(current.cancelledBy ? "cancelled" : "settled");
      return;
    }
    let current = this.passkey;
    if (!current) {
      const origin = this.origin(this.page.url());
      const event = this.record("dialog", { type: "passkey", request: report.request, origin, state: "open" });
      const opened: PasskeyState = { event, request: report.request, origin, requests: new Map(), announced: false };
      // Takeover viewers hear of it once it stays open a moment (see PASSKEY_ANNOUNCE_MS).
      opened.timer = setTimeout(() => {
        if (this.passkey !== opened) return;
        opened.announced = true;
        this.dialogChanged();
      }, PASSKEY_ANNOUNCE_MS);
      current = this.passkey = opened;
    }
    if (current.requests.size < MAX_PASSKEY_REQUESTS) current.requests.set(key, report.request);
  }
  private closePasskey(reason: "settled" | "cancelled" | "navigated" | "crashed" | "closed") {
    const current = this.passkey;
    if (!current) return;
    this.passkey = undefined;
    clearTimeout(current.timer);
    current.event.state = reason === "cancelled" ? "dismissed" : "closed";
    if (current.cancelledBy) current.event.handledBy = current.cancelledBy;
    if (reason !== "closed")
      this.record("dialog", {
        dialogId: current.event.eventId,
        type: "passkey",
        state: current.event.state,
        reason,
        ...(current.cancelledBy ? { handledBy: current.cancelledBy } : {}),
      });
    if (current.announced) this.dialogChanged();
  }
  /** The passkey prompt Chrome shows for this tab (its requests are pending), or null. */
  passkeyPrompt(): PasskeyPrompt | null {
    const current = this.passkey;
    return current
      ? { dialogId: current.event.eventId, type: "passkey", request: current.request, origin: current.origin, state: "open", openedAt: current.event.timestamp }
      : null;
  }
  /**
   * The passkey prompt once its request stayed pending PASSKEY_ANNOUNCE_MS (Chrome rejects some at
   * once, without a prompt, such as `create` from a background tab), or null. Waits at most that long.
   * With `afterInput`, first waits for reports the page sent while handling that input: they come
   * through this session, not with the input's acknowledgement.
   */
  async settledPasskeyPrompt(afterInput = false): Promise<PasskeyPrompt | null> {
    if (afterInput) await this.flushPasskeyReports();
    const current = this.passkey;
    if (current && !current.announced) {
      const remaining = PASSKEY_ANNOUNCE_MS - (Date.now() - Date.parse(current.event.timestamp));
      if (remaining > 0) await this.passkeyClosed(current, remaining + 10);
    }
    return this.passkeyPrompt();
  }
  /**
   * A round trip to the page's script engine on the session the passkey reports arrive on, so every
   * report the page sent before is in. At most PASSKEY_FLUSH_MS; skipped while a JavaScript dialog
   * holds the page or the renderer crashed (it would not answer).
   */
  private async flushPasskeyReports() {
    const cdp = this.cdp;
    // Nor while an HTTP sign-in holds the main frame's navigation: Chrome holds the renderer's messages then (!799),
    // as it does while the main frame loads another page (!845).
    if (!cdp || !this.passkeyDetection || this.dialog || this.crashed || this.httpAuth.holdsMainFrame() || this.navigationLoading()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      cdp.send("Runtime.evaluate", { expression: "0", silent: true }).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PASSKEY_FLUSH_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  /** Cancel the passkey prompt by aborting its requests from an isolated world. True once it closed. */
  private async cancelPasskey(handledBy: "agent" | "viewer"): Promise<boolean> {
    const current = this.passkey,
      cdp = this.cdp;
    if (!current || !cdp) return !current;
    // A crashed renderer took the requests (and Chrome its prompt) with it, and would never answer.
    if (this.crashed) {
      this.closePasskey("crashed");
      return true;
    }
    current.cancelledBy = handledBy;
    const frames = new Set<string>();
    for (const key of current.requests.keys()) {
      const frameId = this.contextFrames.get(Number(key.slice(0, key.indexOf(":"))));
      if (frameId) frames.add(frameId);
    }
    const expression = `dispatchEvent(new Event(${JSON.stringify(this.passkeyCancel)}))`;
    // Both calls run in the renderer: a page that stopped responding must not hold the caller.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(
        [...frames].map(async (frameId) => {
          try {
            const world = await cdp.send("Page.createIsolatedWorld", { frameId, worldName: PASSKEY_WORLD });
            await cdp.send("Runtime.evaluate", { contextId: world.executionContextId, expression });
          } catch {
            /* The frame went away; its request went with it. */
          }
        }),
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PASSKEY_CANCEL_MS);
      }),
    ]);
    clearTimeout(timer);
    const closed = await this.passkeyClosed(current, PASSKEY_CANCEL_MS);
    if (!closed && this.passkey === current) current.cancelledBy = undefined;
    return closed;
  }
  private passkeyClosed(current: PasskeyState, ms: number): Promise<boolean> {
    if (this.passkey !== current) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.changes.delete(changed);
        resolve(this.passkey !== current);
      };
      const changed = () => {
        if (this.passkey !== current) finish();
      };
      const timer = setTimeout(finish, ms);
      this.changes.add(changed);
    });
  }
  /** Takeover: follow this page's JavaScript dialog (null once it closes). Returns the unsubscribe function. */
  onDialog(listener: (dialog: PageDialog | null) => void): () => void {
    this.dialogListeners.add(listener);
    return () => this.dialogListeners.delete(listener);
  }
  /** The open JavaScript dialog's type and text, or else the HTTP sign-in, or else the passkey prompt, for the user who controls this tab. */
  dialogDetails(): PageDialog | null {
    const value = this.dialog?.value;
    if (value) return { type: value.type(), message: value.message(), defaultValue: value.defaultValue() };
    const auth = this.httpAuth.details();
    if (auth) return auth;
    const passkey = this.passkey;
    return passkey?.announced ? { type: "passkey", message: "", defaultValue: "", request: passkey.request, origin: passkey.origin } : null;
  }
  private dialogChanged() {
    // The navigation an open dialog holds waits for its answer (!838).
    for (const deadline of this.deadlines) deadline.update(this.holdsNavigation());
    const details = this.dialogDetails();
    for (const listener of [...this.dialogListeners]) {
      try {
        listener(details);
      } catch {
        /* A takeover listener never affects dialog handling. */
      }
    }
  }
  private isMainFrameNavigation(request: Request): boolean {
    try {
      return request.isNavigationRequest() && request.frame() === this.page.mainFrame();
    } catch {
      return false; // Service worker requests have no frame.
    }
  }
  private isFrameNavigation(request: Request): boolean {
    try {
      return request.isNavigationRequest() && request.frame() !== this.page.mainFrame();
    } catch {
      return false; // Service worker requests have no frame.
    }
  }
  private frameDocumentStarted(request: Request) {
    // A redirect goes on with the load it redirects.
    const from = request.redirectedFrom();
    const load = (from && this.frameDocumentLoads.get(from)) || ++this.frameDocumentSequence;
    this.frameDocumentLoads.set(request, load);
    this.frameDocuments.set(request, load);
    if (this.frameDocuments.size > MAX_FRAME_DOCUMENTS) this.frameDocuments.delete(this.frameDocuments.keys().next().value!);
  }
  private frameDocumentEnded(request: Request) {
    if (!this.frameDocuments.delete(request)) return;
    for (const check of [...this.frameDocumentChecks]) check();
  }
  private dropDetachedFrameDocuments() {
    for (const request of [...this.frameDocuments.keys()]) {
      let detached = true;
      try {
        detached = request.frame().isDetached();
      } catch {
        /* No frame any more. */
      }
      if (detached) this.frameDocumentEnded(request);
    }
  }
  /** Where a navigation of the tab begins, for framesSettled: frames that begin to load from now on belong to it. */
  frameDocumentMark(): number {
    return this.frameDocumentSequence;
  }
  /**
   * After a navigation that began at `mark` reached DOMContentLoaded, which does not wait for the
   * page's frames (!833): resolves once no document that a frame of the page's own origin began to
   * load since `mark`, and before now, still waits for its response, and after `ms` at the latest;
   * at once when there is none, as for nearly every page. A server asks for an HTTP sign-in as it
   * answers, so a sign-in such a frame gets meanwhile ends the action that waits here as the page's
   * own does (run): with http_auth_required. Frames of other origins (ads, embeds) and documents
   * that frames begin to load later are not waited for.
   */
  framesSettled(mark: number, pageUrl: string, ms: number): Promise<void> {
    const origin = httpOrigin(pageUrl);
    if (!origin) return Promise.resolve();
    const begun = this.frameDocumentSequence;
    const waiting = () => {
      for (const [request, load] of this.frameDocuments) if (load > mark && load <= begun && httpOrigin(requestUrl(request)) === origin) return true;
      return false;
    };
    if (!waiting()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.frameDocumentChecks.delete(check);
        resolve();
      };
      const check = () => {
        if (!waiting()) done();
      };
      const timer = setTimeout(done, ms);
      this.frameDocumentChecks.add(check);
    });
  }
  private settleRequest(request: Request) {
    if (this.inflight.delete(request)) {
      this.lastNetworkActivity = Date.now();
      this.noteActivity(request, this.lastNetworkActivity);
    }
  }
  /** Keeps main-frame navigation requests, including the committed document's own. */
  private dropPreviousDocumentRequests() {
    let dropped = false;
    for (const [request, navigation] of this.inflight)
      if (!navigation) {
        this.inflight.delete(request);
        this.noteActivity(request);
        dropped = true;
      }
    if (dropped) this.lastNetworkActivity = Date.now();
  }
  private dropDetachedFrameRequests() {
    let dropped = false;
    for (const request of this.inflight.keys()) {
      let detached = false;
      try {
        detached = request.frame().isDetached();
      } catch {
        // Service worker requests have no frame.
      }
      if (detached) {
        this.inflight.delete(request);
        this.noteActivity(request);
        dropped = true;
      }
    }
    if (dropped) this.lastNetworkActivity = Date.now();
  }
  private noteActivity(request: Request, at = Date.now()) {
    this.activity.push({ at, url: requestUrl(request) });
    if (this.activity.length > MAX_ACTIVITY) this.activityDroppedAt = this.activity.shift()!.at;
  }
  /** See NetworkQuiet. Runtime-local: no renderer round trip. */
  networkQuiet(options: NetworkQuietOptions, at = Date.now()): NetworkQuiet {
    const ignored = (url: string) => !!options.ignore?.(url);
    // A log that overflowed during the wait counts its dropped entries as activity.
    let last = Math.max(options.since, this.activityDroppedAt);
    for (let index = this.activity.length - 1; index >= 0; index--) {
      const entry = this.activity[index]!;
      if (entry.at <= last) break;
      if (!ignored(entry.url)) {
        last = entry.at;
        break;
      }
    }
    const quiet: NetworkQuiet = { quietMs: Math.max(0, at - last), pending: 0, longLived: 0, ignored: 0 };
    for (const request of this.inflight.keys()) {
      if (ignored(requestUrl(request))) quiet.ignored++;
      else if (this.longLived(request, at, options.longRequestMs)) quiet.longLived++;
      else quiet.pending++;
    }
    return quiet;
  }
  /**
   * Up to `limit` redacted URLs (diagnosticUrl) of what kept a networkQuietMs wait from matching:
   * counted requests in flight, then counted requests that started or ended within `windowMs`.
   */
  busyRequestUrls(options: NetworkQuietOptions & { windowMs: number }, at = Date.now(), limit = 5): string[] {
    const ignored = (url: string) => !!options.ignore?.(url);
    const urls = new Set<string>();
    for (const request of this.inflight.keys()) {
      const url = requestUrl(request);
      if (!ignored(url) && !this.longLived(request, at, options.longRequestMs)) urls.add(diagnosticUrl(url));
    }
    const since = Math.max(options.since, at - options.windowMs);
    for (let index = this.activity.length - 1; index >= 0 && this.activity[index]!.at > since; index--)
      if (!ignored(this.activity[index]!.url)) urls.add(diagnosticUrl(this.activity[index]!.url));
    return [...urls].slice(0, limit);
  }
  private longLived(request: Request, at: number, longRequestMs: number) {
    let type = "";
    try {
      type = request.resourceType();
    } catch {
      // Treated as an ordinary request.
    }
    return type === "eventsource" || at - (this.requests.get(request)?.started ?? at) >= longRequestMs;
  }
  /** The tab's long-lived CDP session (Page domain enabled), once attached. */
  session(): CDPSession | undefined {
    return this.cdp;
  }
  /**
   * Whether the tab's main frame is loading another page that has not committed yet (!845), as the
   * tab's session heard it (back-forward-cache.ts). Runtime-local: no renderer round trip.
   */
  navigationLoading(): boolean {
    return !!pendingNavigation(this.page);
  }
  /**
   * The navigation that holds reads of the tab now (!845): the main frame is loading another page,
   * and the page the tab still shows does not answer a trivial evaluation within LOADING_PROBE_MS.
   * Chrome answers no script evaluation, accessibility or DOM read there until the new page
   * commits. Undefined otherwise, also when that page committed meanwhile. `url` is redacted
   * (diagnosticUrl) and untrusted page data.
   */
  async loadingPage(): Promise<{ url: string; pendingMs: number } | undefined> {
    const pending = pendingNavigation(this.page);
    const cdp = this.cdp;
    if (!pending || !cdp) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      // Any answer, also an error, is the renderer's: it is not held.
      cdp.send("Runtime.evaluate", { expression: "0", silent: true }).then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), LOADING_PROBE_MS))),
    ]);
    clearTimeout(timer);
    return answered ? undefined : { url: diagnosticUrl(pending.url), pendingMs: Math.max(0, Date.now() - pending.since) };
  }
  private setCrashed(crashed: boolean) {
    this.crashed = crashed;
    if (!crashed) return;
    this.rendererCrashed = true;
    // Playwright's own session on the tab hears of it too, and keeps the page crashed.
    this.pageCrashed = true;
    for (const listener of [...this.crashListeners]) listener();
    // The crashed renderer's passkey requests (and Chrome's prompt for them) are gone.
    this.closePasskey("crashed");
  }
  /** How a crash limits this tab (tab-crash.ts), or undefined if Playwright saw none. */
  crash(): TabCrash | undefined {
    if (this.crashed) return "renderer";
    if (this.rendererCrashed) return "reloaded";
    return this.pageCrashed ? "frame" : undefined;
  }
  /** Calls listener when the renderer crashes; returns its removal. */
  onCrash(listener: () => void): () => void {
    this.crashListeners.add(listener);
    return () => this.crashListeners.delete(listener);
  }
  /** Network activity observed since the runtime started tracking this tab. No URLs or bodies. */
  networkState(at = Date.now()) {
    let navigationPending = false;
    for (const navigation of this.inflight.values()) if (navigation) navigationPending = true;
    return {
      navigationPending,
      pendingRequests: this.inflight.size,
      networkIdleMs: this.lastNetworkActivity === undefined ? null : Math.max(0, at - this.lastNetworkActivity),
    };
  }
  private origin(url: string) {
    try {
      return new URL(url).origin;
    } catch {
      return "null";
    }
  }
  private actionId() {
    return this.currentAction ?? (this.recentAction && Date.now() - this.recentAction.at < 5000 ? this.recentAction.id : undefined);
  }
  /** An uncaught error or unhandled rejection in this page, from its context's `weberror`: message, name, throw site and stack. */
  pageError(webError: WebError) {
    this.record("page_error", pageErrorDiagnostic(webError.error(), webError.location()));
  }
  diagnosticsSuppressed = false;
  private record(kind: string, data: Record<string, unknown>): Event {
    if (this.diagnosticsSuppressed) data = { redacted: true };
    const event = {
      sequence: ++this.sequence,
      eventId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      kind,
      actionId: this.actionId(),
      ...data,
    };
    this.entries.push(event);
    this.prune();
    for (const changed of this.changes) changed();
    return event;
  }
  private prune() {
    const cutoff = Date.now() - RETENTION_MS;
    this.entries = this.entries.filter((e) => Date.parse(e.timestamp) >= cutoff).slice(-CAPACITY);
  }
  private requestFinished(request: Request, data: Record<string, unknown>) {
    const info = this.requests.get(request);
    if (!info) return;
    this.record("request", {
      ...data,
      url: info.url,
      method: request.method(),
      resourceType: request.resourceType(),
      durationMs: Date.now() - info.started,
      timing: request.timing(),
      actionId: info.actionId,
      category: "page",
    });
    this.requests.delete(request);
  }
  query(input: Record<string, unknown>, diagnostics: boolean) {
    this.prune();
    const after = Number(input.after ?? 0),
      limit = Number(input.limit ?? 50),
      since = input.since ? Date.parse(String(input.since)) : -Infinity;
    const filtered = this.entries.filter(
      (e) =>
        e.sequence > after &&
        (diagnostics ? ["console", "page_error", "request"].includes(e.kind) : !["console", "page_error", "request"].includes(e.kind)) &&
        (!input.kind || e.kind === input.kind) &&
        (!input.level || e.level === input.level) &&
        (!input.failedOnly || e.failed === true || e.kind === "page_error") &&
        Date.parse(e.timestamp) >= since,
    );
    const selected = filtered.slice(0, limit);
    // Error stacks are bounded per response as well as per entry.
    const { entries, omitted } = diagnostics ? boundStacks(selected) : { entries: selected, omitted: 0 };
    return {
      entries,
      ...(omitted
        ? {
            stacksOmitted: omitted,
            stacksRecovery: "Stacks past this response's budget were omitted. Read those entries again with a smaller limit or an after cursor.",
          }
        : {}),
      next: entries.at(-1)?.sequence ?? after,
      more: filtered.length > entries.length,
      oldest: this.entries[0]?.sequence ?? this.sequence,
      latest: this.sequence,
      retention: { maxEntries: CAPACITY, maxAgeMs: RETENTION_MS },
      truncated: after > 0 && after < (this.entries[0]?.sequence ?? 1) - 1,
      untrusted: true,
      category: "page",
    };
  }
  async waitQuery(input: Record<string, unknown>) {
    const first = this.query(input, false);
    if (first.entries.length || !input.timeoutMs) return first;
    let timer: ReturnType<typeof setTimeout> | undefined, changed!: () => void;
    try {
      return await new Promise<ReturnType<BrowserPageEvents["query"]>>((resolve) => {
        changed = () => {
          const result = this.query(input, false);
          if (result.entries.length) resolve(result);
        };
        this.changes.add(changed);
        timer = setTimeout(() => resolve(this.query(input, false)), Number(input.timeoutMs));
        changed();
      });
    } finally {
      clearTimeout(timer);
      this.changes.delete(changed);
    }
  }
  /** The dialog that holds the tab: a JavaScript dialog, or else an HTTP sign-in a site asked for (!799). */
  activeDialog() {
    if (this.dialog) return { ...this.dialog.event, dialogId: this.dialog.event.eventId };
    const auth = this.httpAuth.event();
    return auth ? { ...auth, dialogId: auth.eventId } : null;
  }
  /** Whether a JavaScript dialog is open (it holds the page's input; an HTTP sign-in holds a navigation). */
  javascriptDialogOpen() {
    return !!this.dialog;
  }
  /** The HTTP sign-in this tab waits for (!799), as results report it, or null. */
  httpAuthPrompt(): HttpAuthPrompt | null {
    return this.httpAuth.prompt();
  }
  /** Gives this tab's open HTTP sign-ins to Chrome's own prompt: nobody answers them through the runtime now. */
  handHttpAuthToChrome(reason: string) {
    this.httpAuth.handToChrome(reason);
  }
  pendingAction() {
    return this.pending ? { actionId: this.pending.actionId, status: "pending" } : null;
  }
  /** The running action's navigation reached the bound for a dialog nobody answered (!838). */
  markUnanswered() {
    if (this.pending) this.pending.unanswered = true;
  }
  /**
   * Whether a dialog that can hold a navigation is open: a JavaScript dialog (beforeunload, or one
   * a page shows while it loads) or an HTTP sign-in.
   */
  private holdsNavigation() {
    return !!this.dialog || this.httpAuth.isOpen();
  }
  /**
   * A deadline of `ms` for an action's navigation in this tab, which does not run while a dialog
   * holds the tab (!838). Stop it once the navigation settled.
   */
  navigationDeadline(ms: number): NavigationDeadlineHandle {
    const deadline: NavigationDeadline = new NavigationDeadline(ms, this.holdsNavigation(), () => this.deadlines.delete(deadline));
    this.deadlines.add(deadline);
    return deadline;
  }
  /**
   * `handledBy` is `viewer` when a live-view viewer answered during takeover; tool arguments can never set it.
   * An HTTP sign-in's accept takes an agent's vault values through `reveal`, or what the viewer's user
   * typed (`typed`); its dismiss cancels it (!799).
   */
  async handleDialog(
    input: Record<string, unknown>,
    handledBy: "agent" | "viewer" = "agent",
    options: { reveal?: () => Promise<HttpAuthCredentials>; typed?: HttpAuthCredentials } = {},
  ) {
    // The action the dialog holds, taken before the answer: it may end while the answer waits for
    // the site, and its outcome still belongs in this result.
    const held = this.pending;
    const auth = await this.httpAuth.answer(
      input.dialogId,
      input,
      handledBy === "viewer"
        ? { by: "viewer", typed: options.typed }
        : {
            by: "agent",
            vaultId: typeof input.vaultId === "string" ? input.vaultId : undefined,
            names: input.names as { username: string; password: string } | undefined,
            expectedOrigin: typeof input.expectedOrigin === "string" ? input.expectedOrigin : undefined,
            reveal: options.reveal,
          },
    );
    if (auth) {
      // The blocked action continues exactly once. Surface its result when available; after rejected
      // credentials its navigation waits for the next answer.
      const pending = held ?? this.pending;
      const outcome = auth.handled === true && auth.signIn !== "rejected" && pending ? await this.racePending(pending, 1000) : undefined;
      return { ...auth, ...(auth.handled === true ? { originalAction: outcome ?? this.pendingAction() } : {}), dialog: this.activeDialog() };
    }
    // Vault values answer only an HTTP sign-in.
    if (signsInWithVault(input))
      return {
        handled: false,
        code: this.dialog?.event.eventId === input.dialogId || this.passkey?.event.eventId === input.dialogId ? "not_http_auth" : "stale_dialog",
        dialog: this.activeDialog(),
        recovery: "vaultId, names and expectedOrigin answer only an HTTP sign-in (a dialog of type http_auth) that is still open. Read browser_events for the open dialog.",
      };
    const passkey = this.passkey;
    if (passkey && input.dialogId === passkey.event.eventId) {
      // Completing a passkey prompt needs the user at the browser's computer: it can only be cancelled here.
      if (input.decision !== "dismiss" || input.promptText !== undefined)
        return { handled: false, code: "passkey_requires_user", passkeyPrompt: this.passkeyPrompt(), recovery: PASSKEY_PROMPT_RECOVERY };
      // A JavaScript dialog holds the page: the cancellation could not run in it until that is answered.
      if (this.dialog)
        return {
          handled: false,
          code: "dialog_blocking",
          dialog: this.activeDialog(),
          passkeyPrompt: this.passkeyPrompt(),
          recovery: "The page also shows a JavaScript dialog. Handle that dialog first, then cancel the passkey prompt.",
        };
      if (await this.cancelPasskey(handledBy)) return { handled: true, dialogId: input.dialogId, decision: "dismiss", type: "passkey" };
      return {
        handled: false,
        code: "passkey_cancel_unconfirmed",
        passkeyPrompt: this.passkeyPrompt(),
        recovery: "The passkey prompt did not close. Reload the tab with browser_history {direction: \"reload\"} to end it, or hand the tab to the user with browser_takeover.",
      };
    }
    const current = this.dialog;
    if (!current || current.event.eventId !== input.dialogId) return { handled: false, code: "stale_dialog", dialog: this.activeDialog() };
    if (input.promptText !== undefined && (current.value.type() !== "prompt" || input.decision !== "accept"))
      return { handled: false, code: "prompt_text_requires_accept_prompt" };
    current.event.handledBy = handledBy;
    const accept = input.decision === "accept";
    // Playwright's own session refuses every command once it saw the page crash, while a tab
    // that Chrome reloaded since can open dialogs again: answer it over the tab's session.
    if (this.rendererCrashed && this.cdp)
      await this.cdp.send("Page.handleJavaScriptDialog", { accept, ...(input.promptText !== undefined ? { promptText: String(input.promptText) } : {}) });
    else await (accept ? current.value.accept(input.promptText as string | undefined) : current.value.dismiss());
    current.event.state = input.decision === "accept" ? "accepted" : "dismissed";
    if (this.dialog === current) {
      this.dialog = undefined;
      this.dialogChanged();
    }
    // The original action continues exactly once. Surface its result when available.
    const pending = held ?? this.pending;
    const outcome = pending ? await this.racePending(pending, 1000) : undefined;
    return {
      handled: true,
      dialogId: input.dialogId,
      decision: input.decision,
      originalAction: outcome ?? this.pendingAction(),
      dialog: this.activeDialog(),
    };
  }
  private async racePending(pending: Pending, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.result,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async run(actionId: string, dispatch: () => Promise<unknown>): Promise<unknown> {
    // An open HTTP sign-in holds a navigation of the tab as a JavaScript dialog holds its page (!799).
    const holding = !!this.dialog || this.httpAuth.isOpen();
    if (holding || this.pending) {
      const httpAuth = this.dialog ? null : this.httpAuth.prompt();
      return {
        dispatch: { status: "not_dispatched", code: holding ? "dialog_blocking" : "previous_action_pending" },
        dialog: this.activeDialog(),
        ...(httpAuth ? { httpAuth, recovery: HTTP_AUTH_RECOVERY } : {}),
        pendingAction: this.pendingAction(),
      };
    }
    this.currentAction = actionId;
    let interruptedByDialog = false;
    let wake!: () => void;
    const interrupted = new Promise<Record<string, unknown>>((resolve) => {
      wake = () => {
        interruptedByDialog = true;
        // A sign-in the action's navigation got, unless a JavaScript dialog opened first.
        const auth = this.dialog ? undefined : this.httpAuth.requiredResult(actionId);
        resolve(auth ?? { dispatch: { status: "blocked", actionId, code: "dialog_open" }, dialog: this.activeDialog() });
      };
      this.listeners.add(wake);
    });
    const pending: Pending = { actionId, settled: false, result: Promise.resolve({}) };
    const work = Promise.resolve().then(dispatch);
    pending.result = work
      .then(
        (result) => {
          if (interruptedByDialog) this.record("action", { actionId, status: "completed", outcomeVerified: false });
          return { actionId, status: "completed", result };
        },
        () => {
          // Its navigation ran into the bound for a dialog nobody answers, which still holds it (!838).
          const code = pending.unanswered ? "dialog_unanswered" : "executor_uncertain";
          if (interruptedByDialog) this.record("action", { actionId, status: "unknown", code, retrySafe: false });
          return { actionId, status: "unknown", code, retrySafe: false };
        },
      )
      .finally(() => {
        pending.settled = true;
        if (this.pending === pending) this.pending = undefined;
        this.recentAction = { id: actionId, at: Date.now() };
        this.currentAction = undefined;
        this.listeners.delete(wake);
      });
    this.pending = pending;
    // Preserve thrown failures for the keeper's durable unknown receipt.
    return await Promise.race([work, interrupted]);
  }
  startDownload(download: Download, downloadId: string) {
    const event = this.record("download", {
      state: "started",
      downloadId,
      resourceId: downloadId,
      readiness: "pending",
      filename: download.suggestedFilename().slice(0, 255),
      url: diagnosticUrl(download.url()),
    });
    this.downloads.set(event.eventId, download);
    return (data: Record<string, unknown>) => {
      this.record("download", { ...data, downloadId, resourceId: downloadId, transferId: event.eventId, actionId: event.actionId, filename: event.filename });
      this.downloads.delete(event.eventId);
    };
  }
  chooser(id: string) {
    const value = this.choosers.get(id);
    // Before anything is attached: a definite refusal (!729).
    if (!value || value.document !== this.document || value.event.state !== "open") throw uploadRefusal.chooserExpired();
    value.event.state = "claimed";
    this.choosers.delete(id);
    return value.element;
  }
  private clearChoosers() {
    for (const c of this.choosers.values()) {
      c.event.state = "expired";
      void c.element.dispose().catch(() => undefined);
    }
    this.choosers.clear();
  }
  async cancelTransfer(id: string) {
    const download = this.downloads.get(id),
      chooser = this.choosers.get(id);
    if (download) {
      await download.cancel();
      return { cancelled: true, eventId: id };
    }
    if (chooser) {
      chooser.event.state = "cancelled";
      this.choosers.delete(id);
      await chooser.element.dispose();
      return { cancelled: true, eventId: id };
    }
    return { cancelled: false, code: "transfer_not_active" };
  }
  listAssets() {
    return [...this.assets].map(([assetId, a]) => ({ assetId, url: a.url, size: a.size, mimeType: a.mimeType }));
  }
  async assetBytes(id: string) {
    const asset = this.assets.get(id);
    if (!asset || asset.document !== this.document) throw new Error("Asset is no longer in the current document's observed responses.");
    const body = await asset.response.body();
    if (body.length > 8 * 1024 * 1024 || body.length > asset.size) throw new Error("Asset exceeds declared size or 8 MiB.");
    return { bytes: body, mimeType: asset.mimeType };
  }
}
