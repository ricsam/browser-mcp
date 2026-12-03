import type { CDPSession, Page, Request } from "playwright-core";
import { HTTP_AUTH_DIALOG, MAX_HTTP_AUTH_REALM } from "../../../shared/http-auth";
import { RuntimeFault } from "../runtime/failures";

/**
 * HTTP sign-ins (Threadline !799). A server answers a page's request with 401 and a Basic or
 * Digest challenge; Chrome's own handling cancels a main-frame navigation, commits a blank error
 * page and shows its sign-in prompt outside the page, where only a person at the browser's
 * computer can answer it (and nobody sees it in a background tab). Instead, each tab's events
 * session intercepts document requests at the request stage, which is what makes Chrome hand that
 * session the challenges (`Fetch.authRequired`; a response-stage pattern gets none). Every request
 * goes on at once, unchanged; a challenge the runtime holds waits until it is answered:
 * `ProvideCredentials`, `CancelAuth` (the site's 401 page) or `Default` (Chrome's own prompt).
 * While a main-frame navigation is held, Chrome answers nothing its renderer would (scripts,
 * Page.enable, layout metrics, a session's detach); screenshots, the screencast, Target and
 * history still work. Measured with Chrome 157.
 */

/** Longest wait for Chrome to acknowledge the interception (the browser process answers). */
const ENABLE_MS = 1_500;
/** Longest wait, after credentials were sent, for the site's answer. */
const OUTCOME_MS = 5_000;
/** Bound on the requests whose attempts are remembered. */
const MAX_TRACKED = 200;

export type HttpAuthScheme = "basic" | "digest";
/**
 * An HTTP sign-in Chrome holds a navigation for, as results report it. `origin` is the server
 * that asks, the one credentials go to; `realm` is that server's own text and `url` the request's
 * address with query values redacted: untrusted data.
 */
export type HttpAuthPrompt = {
  dialogId: string;
  type: typeof HTTP_AUTH_DIALOG;
  origin: string;
  realm: string;
  scheme: HttpAuthScheme;
  url: string;
  frame: "main" | "iframe";
  attempt: number;
  state: "open";
  openedAt: string;
  untrusted: true;
};
/** A username and password for one answer: used in one CDP call, never kept, logged or returned. */
export type HttpAuthCredentials = { username: string; password: string };
/** Who answers a sign-in, and with what. */
export type HttpAuthAnswer =
  | {
      by: "agent";
      /** browser_handle_dialog's sign-in arguments, checked by the preflight (shared/http-auth.ts). */
      vaultId?: string;
      names?: { username: string; password: string };
      expectedOrigin?: string;
      /** Reads the named values from the runtime's local vault, for this caller only. */
      reveal?: () => Promise<HttpAuthCredentials>;
    }
  | { by: "viewer"; typed?: HttpAuthCredentials };
type EventRecord = { eventId: string; timestamp: string; [key: string]: unknown };
export type HttpAuthHost = {
  page: Page;
  record(kind: string, data: Record<string, unknown>): EventRecord;
  /** A request's address with query values redacted (diagnosticUrl). */
  redact(url: string): string;
  /** Whether the runtime answers a first challenge in this tab now; otherwise Chrome shows its prompt. */
  holds(): boolean;
  /** A sign-in opened (wake an action it blocks, tell takeover viewers) or closed (tell viewers). */
  changed(opened: boolean): void;
};
type Held = {
  event: EventRecord;
  requestId: string;
  frameId: string;
  main: boolean;
  /** The request's whole address, only to recognize its outcome: never reported. */
  url: string;
  origin: string;
  realm: string;
  scheme: HttpAuthScheme;
  attempt: number;
  /** Its vault values are being read: a second answer waits for the first. */
  answering: boolean;
};
type Outcome = { kind: "rejected"; next: Held } | { kind: "answered"; status: number } | { kind: "failed" } | { kind: "pending" };

/** How to answer an open HTTP sign-in: constant text; the sign-in itself is in httpAuth. */
export const HTTP_AUTH_RECOVERY =
  'A site asks for a username and password (an HTTP sign-in, in httpAuth). Answer it with browser_handle_dialog and its dialogId: decision "dismiss" cancels it and the tab shows the site\'s 401 page; "accept" signs in with vaultId and names (the names of the local vault values from browser_capture_secrets that hold the username and the password, never the values) and expectedOrigin, the exact origin the user authorized them for. Without such values, hand the tab to the user with browser_takeover: live view asks them to sign in. Other actions on this tab are refused until the sign-in is answered.';
const REJECTED_RECOVERY =
  "The site rejected these credentials and asks again (httpAuth, a new dialogId): check that the vault values are this site's username and password, or ask the user. Answer the new sign-in or dismiss it; do not send the same values again.";
const GONE_RECOVERY =
  "Chrome no longer has this sign-in's request: the page navigated elsewhere, or its navigation was stopped. Nothing was sent. Read browser_events and the page.";
const refusal = (code: string, recovery: string, details: Record<string, unknown>) => new RuntimeFault(code, recovery, true, details, true);
/** Playwright's protocol log prints every CDP message, the credentials' too. */
const protocolLogging = () => /\*|pw:protocol/.test(process.env.DEBUG ?? "");
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
};

async function bounded(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work.catch(() => undefined), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** The HTTP sign-ins of one tab, on its events session (browser-events.ts). */
export class HttpAuthPrompts {
  /** Challenges Chrome holds for the runtime, by interception ID. */
  private readonly held = new Map<string, Held>();
  /** How often each request was challenged, for `attempt`. Bounded. */
  private readonly attempts = new Map<string, number>();
  /** Requests whose challenge went to Chrome's own prompt: its repeated challenges stay Chrome's. */
  private readonly chrome = new Set<string>();
  /** Answered sign-ins whose site answer is awaited, by interception ID. */
  private readonly waits = new Map<string, { url: string; resolve: (outcome: Outcome) => void }>();
  private cdp?: CDPSession;
  /** The main frame's CDP ID, which is the page target's ID. */
  private mainFrameId?: string;
  constructor(private readonly host: HttpAuthHost) {}

  /** Intercepts the tab's document requests; resolves once Chrome acknowledged it (bounded). */
  async watch(cdp: CDPSession): Promise<void> {
    this.cdp = cdp;
    cdp.on("Fetch.requestPaused", ({ requestId }) => this.quietly(() => cdp.send("Fetch.continueRequest", { requestId })));
    cdp.on("Fetch.authRequired", (event) => this.required(cdp, event));
    // A new document in a frame ends the navigation its sign-in held; a removed frame takes it along.
    cdp.on("Page.frameNavigated", ({ frame }) => this.closeFrame(frame.id, "navigated"));
    cdp.on("Page.frameDetached", ({ frameId }) => this.closeFrame(frameId, "frame_removed"));
    // A detached session's held challenges go to Chrome's own handling.
    cdp.on("close", () => this.release("gone"));
    // Chrome answers these in order, the target first: its ID is known before any challenge arrives.
    await Promise.all([
      bounded(
        cdp.send("Target.getTargetInfo").then(({ targetInfo }) => {
          this.mainFrameId = targetInfo.targetId;
        }),
        ENABLE_MS,
      ),
      bounded(cdp.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] }), ENABLE_MS),
    ]);
  }

  private required(
    cdp: CDPSession,
    { requestId, request, frameId, resourceType, authChallenge }: { requestId: string; request: { url: string }; frameId: string; resourceType: string; authChallenge: { source?: string; origin: string; scheme: string; realm: string } },
  ) {
    const scheme = String(authChallenge?.scheme ?? "").toLowerCase();
    const attempt = (this.attempts.get(requestId) ?? 0) + 1;
    this.attempts.set(requestId, attempt);
    if (this.attempts.size > MAX_TRACKED) this.attempts.delete(this.attempts.keys().next().value!);
    // A server's Basic or Digest challenge to a document, which Chrome's prompt would ask a person
    // for. Proxies, other schemes and tabs nobody answers through the runtime now keep Chrome's own
    // handling, and so does a request Chrome's prompt already answers. A request the runtime
    // answered that asks again stays held, so that the answer hears of the rejection.
    const eligible = authChallenge?.source === "Server" && (scheme === "basic" || scheme === "digest") && resourceType === "Document";
    if (!eligible || this.chrome.has(requestId) || (attempt === 1 && !this.host.holds())) {
      this.chrome.add(requestId);
      if (this.chrome.size > MAX_TRACKED) this.chrome.delete(this.chrome.values().next().value!);
      this.waits.get(requestId)?.resolve({ kind: "pending" });
      this.quietly(() => cdp.send("Fetch.continueWithAuth", { requestId, authChallengeResponse: { response: "Default" } }));
      return;
    }
    let origin = originOf(request.url);
    try {
      origin = new URL(authChallenge.origin).origin;
    } catch {
      /* The request's own origin, then. */
    }
    // The server's own text, shown as data: no control characters, bounded.
    // eslint-disable-next-line no-control-regex
    const realm = String(authChallenge.realm ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, MAX_HTTP_AUTH_REALM);
    const main = frameId === this.mainFrameId;
    // A frame navigates once at a time: a sign-in still open in it belongs to a replaced navigation.
    for (const other of [...this.held.values()]) if (other.frameId === frameId && other.requestId !== requestId) this.close(other, "closed", "replaced");
    const event = this.host.record("dialog", { type: HTTP_AUTH_DIALOG, origin, realm, scheme, url: this.host.redact(request.url), frame: main ? "main" : "iframe", attempt, state: "open" });
    const state: Held = { event, requestId, frameId, main, url: request.url, origin, realm, scheme: scheme as HttpAuthScheme, attempt, answering: false };
    this.held.set(requestId, state);
    // The answer that sent rejected credentials hears of the new challenge.
    this.waits.get(requestId)?.resolve({ kind: "rejected", next: state });
    this.host.changed(true);
  }

  /** A CDP call an event handler makes: whatever it throws, now or later, is dropped. */
  private quietly(call: () => Promise<unknown>) {
    try {
      void call().catch(() => undefined);
    } catch {
      /* A closed session: Chrome gave its requests to its own handling. */
    }
  }

  /** A sign-in is no longer open. Returns the closing event it recorded. */
  private close(state: Held, outcome: "accepted" | "dismissed" | "closed", reason: string, handledBy?: "agent" | "viewer"): EventRecord | undefined {
    if (this.held.get(state.requestId) !== state) return undefined;
    this.held.delete(state.requestId);
    state.event.state = outcome;
    if (handledBy) state.event.handledBy = handledBy;
    const closing = this.host.record("dialog", { dialogId: state.event.eventId, type: HTTP_AUTH_DIALOG, state: outcome, reason, ...(handledBy ? { handledBy } : {}) });
    this.host.changed(false);
    return closing;
  }

  private closeFrame(frameId: string, reason: string) {
    for (const state of [...this.held.values()]) if (state.frameId === frameId) this.close(state, "closed", reason);
  }

  /** A navigation's request got its response (status) or failed (null). */
  requestEnded(request: Request, status: number | null) {
    if (!this.held.size && !this.waits.size) return;
    let url: string;
    try {
      if (!request.isNavigationRequest()) return;
      url = request.url();
    } catch {
      return; // A service worker's request has no frame.
    }
    for (const wait of this.waits.values())
      if (wait.url === url) {
        wait.resolve(status === null ? { kind: "failed" } : { kind: "answered", status });
        return;
      }
    // A held navigation that was stopped or replaced: Chrome aborted its request.
    if (status === null) for (const state of [...this.held.values()]) if (state.url === url) this.close(state, "closed", "aborted");
  }

  /** The tab closed: its held navigations went with it. */
  pageClosed() {
    this.held.clear();
    for (const wait of [...this.waits.values()]) wait.resolve({ kind: "failed" });
  }

  /** Closes every open sign-in with `reason`; Chrome already gave their requests to its own handling. */
  private release(reason: string) {
    if (this.cdp && this.held.size) for (const state of [...this.held.values()]) this.close(state, "closed", reason);
    this.cdp = undefined;
    for (const wait of [...this.waits.values()]) wait.resolve({ kind: "pending" });
  }

  /**
   * Gives the open sign-ins to Chrome, which shows its own prompt for them: nobody can answer
   * them through the runtime now (it disconnected or paused, or the tab was handed to the user).
   */
  handToChrome(reason: string) {
    const cdp = this.cdp;
    for (const state of [...this.held.values()]) {
      this.close(state, "closed", reason);
      if (cdp) {
        this.chrome.add(state.requestId);
        this.quietly(() => cdp.send("Fetch.continueWithAuth", { requestId: state.requestId, authChallengeResponse: { response: "Default" } }));
      }
    }
  }

  private first(): Held | undefined {
    return this.held.values().next().value;
  }
  /** Whether a sign-in is open in this tab. */
  isOpen() {
    return this.held.size > 0;
  }
  /** Whether the main frame's navigation is held: Chrome then answers nothing its renderer would. */
  holdsMainFrame() {
    for (const state of this.held.values()) if (state.main) return true;
    return false;
  }
  isOpenDialog(dialogId: unknown) {
    for (const state of this.held.values()) if (state.event.eventId === dialogId) return true;
    return false;
  }
  /** The dialog event of the first open sign-in. */
  event(): EventRecord | undefined {
    return this.first()?.event;
  }
  private promptOf(state: Held): HttpAuthPrompt {
    return {
      dialogId: state.event.eventId,
      type: HTTP_AUTH_DIALOG,
      origin: state.origin,
      realm: state.realm,
      scheme: state.scheme,
      url: String(state.event.url),
      frame: state.main ? "main" : "iframe",
      attempt: state.attempt,
      state: "open",
      openedAt: state.event.timestamp,
      untrusted: true,
    };
  }
  /** The first open sign-in, as results report it, or null. */
  prompt(): HttpAuthPrompt | null {
    const state = this.first();
    return state ? this.promptOf(state) : null;
  }
  /** What a takeover's viewer shows of the first open sign-in (shared/protocol.ts LiveDialog). */
  details(): { type: typeof HTTP_AUTH_DIALOG; message: string; origin: string; realm: string; scheme: HttpAuthScheme; frame: "main" | "iframe"; attempt: number } | null {
    const state = this.first();
    return state ? { type: HTTP_AUTH_DIALOG, message: "", origin: state.origin, realm: state.realm, scheme: state.scheme, frame: state.main ? "main" : "iframe", attempt: state.attempt } : null;
  }
  /** What an action this sign-in interrupted returns: its navigation waits for the answer. */
  requiredResult(actionId: string): Record<string, unknown> | undefined {
    const state = this.first();
    if (!state) return undefined;
    return {
      code: "http_auth_required",
      dispatch: { status: "blocked", actionId, code: "http_auth_required" },
      httpAuth: this.promptOf(state),
      recovery: HTTP_AUTH_RECOVERY,
    };
  }

  /**
   * Answers the open sign-in `dialogId`, or returns undefined when it is not one. `dismiss` sends
   * CancelAuth: the tab shows the site's 401 response. `accept` sends a username and password: an
   * agent's are read from the local vault after every check below passed, a viewer's are what the
   * user typed in live view. They are used for one CDP call and dropped: never kept, logged or
   * returned. An agent's refusals are definite RuntimeFaults sent before anything reached the site.
   */
  async answer(dialogId: unknown, input: Record<string, unknown>, answer: HttpAuthAnswer): Promise<Record<string, unknown> | undefined> {
    let state: Held | undefined;
    for (const held of this.held.values()) if (held.event.eventId === dialogId) state = held;
    if (!state) return undefined;
    const cdp = this.cdp;
    const prompt = this.promptOf(state);
    const details = { httpAuth: prompt };
    if (!cdp) return { handled: false, code: "stale_dialog", httpAuth: prompt, recovery: GONE_RECOVERY };
    if (state.answering)
      throw refusal("http_auth_answer_pending", "Read browser_events: the sign-in may have closed meanwhile. Answer it again only if it is still open.", details);
    if (input.promptText !== undefined) return { handled: false, code: "prompt_text_requires_accept_prompt", httpAuth: prompt };
    const accept = input.decision === "accept";
    let credentials: HttpAuthCredentials | undefined;
    if (accept && answer.by === "viewer") {
      // The person decides, as in Chrome's own prompt: no origin or frame rule. Nothing is sent
      // while Playwright's protocol log would print it.
      if (!answer.typed || protocolLogging()) return { handled: false, code: answer.typed ? "http_auth_logging_enabled" : "http_auth_credentials_required" };
      credentials = answer.typed;
    } else if (accept && answer.by === "agent") {
      if (!answer.names || !answer.reveal) throw refusal("http_auth_credentials_required", HTTP_AUTH_RECOVERY, details);
      if (answer.expectedOrigin !== state.origin)
        throw refusal(
          "http_auth_origin_mismatch",
          "Values are sent only to the exact origin the user authorized. Check httpAuth.origin: if the user authorized it, pass it as expectedOrigin; if the site redirected there, ask the user first. Nothing was sent.",
          { ...details, expectedOrigin: answer.expectedOrigin },
        );
      // As a page must not get another site signed in inside it: an iframe's sign-in only for the page's own origin.
      const pageOrigin = originOf(this.host.page.url());
      if (!state.main && pageOrigin !== state.origin)
        throw refusal(
          "http_auth_frame_refused",
          "Dismiss it, or open httpAuth.origin in a tab of its own if the user authorized signing in there. Nothing was sent.",
          { ...details, pageOrigin },
        );
      if (protocolLogging())
        throw refusal("http_auth_logging_enabled", "Ask the user to restart the Browser MCP CLI without DEBUG set, or to sign in themselves in live view (browser_takeover). Nothing was sent.", details);
      state.answering = true;
      try {
        credentials = await answer.reveal();
      } catch {
        // Whatever the vault said (unknown, expired, revoked, another scope's): nothing was sent.
        throw refusal(
          "http_auth_secret_unavailable",
          "Check the vault with browser_list_secrets: a vault lasts five minutes and ends when the page, or the frame, it was captured from navigates, or when its tab closes. Capture the values again with browser_capture_secrets if the user authorized that, or hand the tab to the user with browser_takeover. Nothing was sent.",
          { ...details, vaultId: answer.vaultId },
        );
      } finally {
        state.answering = false;
      }
      if (this.held.get(state.requestId) !== state) {
        credentials = undefined;
        throw refusal("http_auth_closed", "Read browser_events and the page: the page navigated, or the user answered it. Nothing was sent.", details);
      }
    }
    if (credentials && state.scheme === "basic" && credentials.username.includes(":")) {
      credentials = undefined;
      if (answer.by === "viewer") return { handled: false, code: "http_auth_username_unsupported" };
      throw refusal("http_auth_username_unsupported", "Check the vault value that holds the username. Nothing was sent.", details);
    }
    let outcome: Promise<Outcome> | undefined;
    if (accept) {
      const { requestId, url } = state;
      outcome = new Promise<Outcome>((resolve) => {
        const finish = (value: Outcome) => {
          clearTimeout(timer);
          if (this.waits.get(requestId) === wait) this.waits.delete(requestId);
          resolve(value);
        };
        const wait = { url, resolve: finish };
        const timer = setTimeout(() => finish({ kind: "pending" }), OUTCOME_MS);
        this.waits.set(requestId, wait);
      });
    }
    // Closed, with its closing event, before the answer: Chrome may challenge again at once.
    const closing = this.close(state, accept ? "accepted" : "dismissed", accept ? "credentials" : "cancelled", answer.by);
    let sent = true;
    try {
      await cdp.send(
        "Fetch.continueWithAuth",
        credentials
          ? { requestId: state.requestId, authChallengeResponse: { response: "ProvideCredentials", username: credentials.username, password: credentials.password } }
          : { requestId: state.requestId, authChallengeResponse: { response: "CancelAuth" } },
      );
    } catch {
      sent = false;
    }
    credentials = undefined;
    if (!sent) {
      this.waits.get(state.requestId)?.resolve({ kind: "pending" });
      // Nothing was answered: the sign-in's request was gone.
      for (const event of [state.event, closing])
        if (event) {
          event.state = "closed";
          delete event.handledBy;
        }
      if (closing) closing.reason = "gone";
      return { handled: false, code: "stale_dialog", httpAuth: prompt, recovery: GONE_RECOVERY };
    }
    const result: Record<string, unknown> = {
      handled: true,
      dialogId: prompt.dialogId,
      decision: accept ? "accept" : "dismiss",
      type: HTTP_AUTH_DIALOG,
      origin: state.origin,
      ...(answer.by === "agent" && answer.names ? { vaultId: answer.vaultId, names: { ...answer.names } } : {}),
    };
    if (outcome) {
      const settled = await outcome;
      if (settled.kind === "rejected") Object.assign(result, { signIn: "rejected", httpAuth: this.promptOf(settled.next), recovery: REJECTED_RECOVERY });
      else if (settled.kind === "answered")
        Object.assign(result, {
          signIn: "answered",
          responseStatus: settled.status,
          // Chrome's own auth cache, as after a person's sign-in; the runtime keeps nothing.
          note: "Chrome sends these credentials to this site's realm by itself until this browser session's Chrome quits.",
        });
      else if (settled.kind === "failed") Object.assign(result, { signIn: "failed", note: "The navigation failed after the credentials were sent: read the page and browser_diagnostics." });
      else Object.assign(result, { signIn: "sent", note: "The credentials were sent; the site's answer has not arrived yet. Read the page before going on." });
    }
    return result;
  }
}
