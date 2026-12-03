/**
 * Live-view viewer shared by the dashboard Watch page and the MCP App
 * (browser-mcp#1). Framework-free: it renders into a container element.
 *
 * - Frames are decoded with `createImageBitmap` and drawn onto a <canvas>
 *   (no blob: URLs, so it works under strict MCP App CSPs). Only the newest
 *   pending frame is decoded; older ones are dropped.
 * - The agent cursor overlay (pointer, click ripple, scroll indicator,
 *   "typing…", current action) is drawn here, never injected into the page.
 * - Tickets come from `getTicket()` for every (re)connection and are sent in
 *   the WebSocket's first message, never in a URL, and never stored.
 * - Takeover (Threadline !658): the user can take control of the streamed tab
 *   and give it back; while they hold it, `InputCapture` relays their pointer,
 *   wheel and keyboard input, the toolbar offers back, forward and reload, and
 *   page dialogs and passkey prompts (which Chrome draws outside the page) are
 *   shown and answered here. On touch screens (!798) a finger held still drags,
 *   pointer mode, a button on the picture, moves the pointer without clicking,
 *   two fingers zoom the picture (!802), and Fit lays the tab out at the picture's
 *   size while the user controls it, with a runtime that takes it (!805).
 */
import { iconButton, icon, setButton } from "./icons";
import { InputCapture, type TouchChange } from "./input";
import { SignInCard } from "./sign-in-card";
import {
  checkGrant,
  MAX_DIALOG_TEXT,
  MAX_FIT_DIMENSION,
  parseFrame,
  type ControlEndReason,
  type FitViewport,
  type FrameHeader,
  type LiveCursorEvent,
  type LiveDialog,
  type LiveInputEvent,
  type Navigation,
  type RelayMessage,
  type RelayStatus,
  type TicketGrant,
  type ViewerControl,
} from "./wire";

export type LiveViewerOptions = {
  getTicket(): Promise<TicketGrant>;
  /** Extra toolbar controls, before Stop (e.g. the MCP App's display modes). */
  actions?: HTMLElement[];
  /** Show the relay/privacy note under the picture (default true; the MCP App leaves it out). */
  footnote?: boolean;
  /** Called after the viewer asked the relay to end the stream. */
  onStop?(): void;
  onStateChange?(state: ViewerDisplayState): void;
};

export type ViewerDisplayState = {
  phase: "connecting" | "live" | "ended" | "error";
  state: string;
  title: string;
  detail: string;
  streaming: boolean;
  /** Takeover: who controls the streamed tab; "none" when the runtime cannot hand it over. */
  control: "agent" | "user" | "none";
};

const PING_MS = 20_000;
const FIRST_FRAME_MS = 10_000;
const MAX_RECONNECTS = 6;
const FINAL_CODES = new Set([4400, 4401, 4410, 4429]);

const END_TEXT: Record<string, [string, string]> = {
  stopped_by_viewer: ["Live view stopped", "Streaming ended for every viewer of this browser."],
  stopped_by_user: ["Stopped in the browser", "The browser's owner stopped live view locally."],
  revoked: ["Access revoked", "The credential that opened this view was revoked or expired."],
  idle: ["Disconnected", "The view was idle for too long."],
  server_shutdown: ["Server restarted", "The live-view connection was closed by the server."],
  unauthorized: ["Access denied", "The view ticket was invalid, already used or expired."],
  too_many: ["Too many viewers", "Too many viewers are watching this browser. Try again later."],
  invalid: ["Disconnected", "The live-view connection was closed."],
  unreachable: ["Can't reach live view", "The relay could not be reached. Check your connection."],
};

/** Why a takeover ended, as the user is told. */
const CONTROL_ENDED: Record<ControlEndReason, string> = {
  user_released: "You gave control back to the agent.",
  reclaim_accepted: "You gave control back to the agent.",
  reclaim_timeout: "Control returned to the agent: you made no input after it asked for control back.",
  agent_reclaimed: "The agent took back control.",
  tab_closed: "The tab was closed, so control returned to the agent.",
  live_view_stopped: "Live view stopped, so control returned to the agent.",
  runtime_changed: "The browser restarted, so control returned to the agent.",
  revoked: "Access was revoked, so control returned to the agent.",
  unavailable: "Takeover is no longer available in this browser, so control returned to the agent.",
};
const CONTROL_REFUSED: Record<string, string> = {
  unavailable: "You can take control while the stream shows the tab. Wait for the picture, then try again.",
  other_tab: "You already control another tab of this browser. Give it back first.",
  unsupported: "This browser's runtime can't hand over control. Update the Browser MCP CLI.",
  rate_limited: "Too many control requests. Wait a few seconds, then try again.",
};
const DIALOG_TEXT: Record<Exclude<LiveDialog["type"], "passkey" | "http_auth">, { title: string; accept: string; dismiss?: string }> = {
  alert: { title: "The page shows a message", accept: "OK" },
  confirm: { title: "The page asks you to confirm", accept: "OK", dismiss: "Cancel" },
  prompt: { title: "The page asks for input", accept: "OK", dismiss: "Cancel" },
  beforeunload: { title: "Leave this page? Changes you made may not be saved.", accept: "Leave", dismiss: "Stay" },
};
const PASSKEY_TEXT =
  "Chrome shows the passkey prompt on the computer that runs the browser, outside the page: live view can't show it, and the page ignores your input until it's done. Complete it there (Touch ID, a security key or your phone), or cancel it to sign in another way.";
const NAV_TEXT: Record<Navigation, string> = { back: "Back", forward: "Forward", reload: "Reload" };
/** While an agent action that was already running in the tab the user controls finishes: input is not taken yet. */
const BUSY_HINT = "The agent's current action finishes first. You can use the tab in a moment.";
/** For screen readers, once that action has finished and the user still controls the tab. */
const READY_TEXT = "The agent's action finished. You can use the tab now.";
/** Briefly, after Tab brings the keyboard into the picture. */
const KEYBOARD_HINT = "Shift+Esc releases the keyboard";
/** Touch screens, once per device: nothing on the page shows how to drag or point (!798). */
const TOUCH_HINT = "Touch and hold to drag. For hover menus, turn on pointer mode (the arrow button).";
const POINTER_HINT = "Pointer mode: one finger moves the pointer, a tap clicks. Turn it off to scroll.";
const TOUCH_HINT_MS = 6000;
const TOUCH_HINT_KEY = "browser-mcp.liveView.touchHint";
const POINTER_HINT_KEY = "browser-mcp.liveView.pointerHint";
/** For screen readers: pointer mode turning on and off, and a held finger pressing the mouse button. */
const POINTER_ON_TEXT = "Pointer mode on: one finger moves the mouse pointer without clicking.";
const POINTER_OFF_TEXT = "Pointer mode off: one finger scrolls.";
const PRESS_TEXT = "Mouse button down. Move your finger to drag, lift it to let go.";
/**
 * Fit (!805): on touch screens, while the user controls the tab, it is laid out at the picture's
 * size (the site's phone layout, where it has one). On by default on small screens, remembered
 * per device (or in this page, where there is no storage).
 */
const FIT_KEY = "browser-mcp.liveView.fit";
const FIT_SMALL_SCREEN_PX = 820;
/** A narrower picture still asks for this much: few sites lay themselves out for less. */
const MIN_FIT_PX = 320;
/** The picture's size goes out once it has held this long (a rotation, a host resizing the app). */
const FIT_SETTLE_MS = 300;
const FIT_ON_TEXT = "Fit on: the tab is laid out at this screen's size while you control it.";
const FIT_OFF_TEXT = "Fit off: the tab keeps its own size.";
/** Fit as chosen in this page, where it cannot be stored. */
let fitChoice: boolean | undefined;
function fitPreferred(): boolean {
  try {
    const stored = localStorage.getItem(FIT_KEY);
    if (stored === "1" || stored === "0") return stored === "1";
  } catch { /* no storage here */ }
  if (fitChoice !== undefined) return fitChoice;
  return typeof screen !== "undefined" && Math.min(screen.width, screen.height) <= FIT_SMALL_SCREEN_PX;
}
function rememberFit(on: boolean) {
  fitChoice = on;
  try { localStorage.setItem(FIT_KEY, on ? "1" : "0"); } catch { /* kept for this page */ }
}
/** Hints already shown in this page, where it cannot store them (an MCP App in a sandboxed frame, say). */
const hintsShown = new Set<string>();
/** True the first time on this device, or in this page when it has no storage. */
function firstTime(key: string): boolean {
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "1");
    return true;
  } catch {
    if (hintsShown.has(key)) return false;
    hintsShown.add(key);
    return true;
  }
}
const hostOf = (origin: string | undefined) => {
  try { return origin ? new URL(origin).host : undefined; } catch { return undefined; }
};

function describe(status: RelayStatus | undefined): [string, string] {
  if (!status) return ["Connecting…", "Opening the live-view connection."];
  switch (status.state) {
    case "offline":
      return ["Browser offline", "The browser is paused or disconnected. The view resumes when it reconnects."];
    case "unsupported":
      return ["Live view unsupported", "This native runtime does not advertise live-view support. Check its version and capabilities."];
    case "waiting_opt_in":
    case "disabled":
      return ["Waiting for opt-in", "Live view is off. Only the browser owner can enable it locally in the native runtime."];
    case "idle":
      return status.detail === "tab_closed"
        ? ["Waiting for the agent", "The agent's tab was closed. Streaming resumes when the agent uses another tab."]
        : ["Waiting for the agent", "Streaming starts when the agent operates a tab."];
    case "starting":
      return ["Starting…", "Attaching to the agent's tab."];
    case "streaming":
      return ["Live", ""];
    case "not_visible":
      return ["Tab not visible", "The agent's tab is hidden or its window is minimized. Showing the last picture."];
    case "blocked":
      return ["Capture unavailable", "The runtime could not authorize or capture this tab. Chrome restrictions or an older runtime's target policy may prevent streaming."];
    case "other_tab":
      return ["Agent is in another tab", "This view is limited to one tab; the agent is operating a different one."];
    case "stopped":
      return status.detail === "user_stopped"
        ? ["Stopped in the browser", "The browser's owner stopped live view locally."]
        : status.detail === "media_closed" || status.detail === "media_unavailable"
          ? ["Stream interrupted", "Reconnecting to the browser's stream…"]
          : ["Stream stopped", "The browser stopped streaming."];
  }
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const toolLabel = (tool: string) => tool.replace(/^browser_/, "").replaceAll("_", " ");

type Pointer = { x: number; y: number; fromX: number; fromY: number; at: number };
type Ripple = { x: number; y: number; at: number; button: string };
type Scroll = { x: number; y: number; dx: number; dy: number; at: number };

/** Agent cursor overlay, in CSS-pixel page coordinates mapped onto the frame. */
class CursorOverlay {
  navSeq = 0;
  pointer?: Pointer;
  ripples: Ripple[] = [];
  scrolls: Scroll[] = [];
  typingUntil = 0;
  navigatingUntil = 0;
  action?: { tool: string; phase: "start" | "end"; ok?: boolean; at: number };

  handle(event: LiveCursorEvent, now: number) {
    if (event.navSeq < this.navSeq) return; // belongs to a previous document
    const move = (x: number, y: number) => {
      const current = this.position(now);
      this.pointer = { x, y, fromX: current?.x ?? x, fromY: current?.y ?? y, at: now };
    };
    switch (event.type) {
      case "pointer":
        move(event.x, event.y);
        break;
      case "click":
        move(event.x, event.y);
        this.ripples.push({ x: event.x, y: event.y, at: now, button: event.button });
        break;
      case "scroll":
        move(event.x, event.y);
        this.scrolls.push({ x: event.x, y: event.y, dx: event.deltaX, dy: event.deltaY, at: now });
        break;
      case "typing":
        this.typingUntil = now + 1500;
        break;
      case "action":
        this.action = { tool: event.tool, phase: event.phase, ok: event.ok, at: now };
        break;
      case "navigation":
        this.navigatingUntil = now + 2000;
        this.navSeq = Math.max(this.navSeq, event.navSeq);
        break;
    }
    this.ripples = this.ripples.slice(-8);
    this.scrolls = this.scrolls.slice(-4);
  }

  /** A frame of a newer document arrived: drop effects of the old one. */
  document(navSeq: number) {
    if (navSeq <= this.navSeq) return;
    this.navSeq = navSeq;
    this.ripples = [];
    this.scrolls = [];
    this.navigatingUntil = 0;
  }

  position(now: number) {
    const p = this.pointer;
    if (!p) return undefined;
    const t = Math.min(1, (now - p.at) / 180);
    const ease = 1 - (1 - t) ** 3;
    return { x: p.fromX + (p.x - p.fromX) * ease, y: p.fromY + (p.y - p.fromY) * ease };
  }

  animating(now: number) {
    return (
      (this.pointer !== undefined && now - this.pointer.at < 200) ||
      this.ripples.some((r) => now - r.at < 700) ||
      this.scrolls.some((s) => now - s.at < 900)
    );
  }

  draw(ctx: CanvasRenderingContext2D, frame: FrameHeader, width: number, height: number, now: number) {
    ctx.clearRect(0, 0, width, height);
    const sx = width / frame.deviceWidth;
    const sy = height / frame.deviceHeight;
    const px = (x: number) => x * sx;
    const py = (y: number) => (y + frame.offsetTop) * sy;
    const unit = Math.max(1, width / 900);
    this.ripples = this.ripples.filter((r) => now - r.at < 700);
    for (const ripple of this.ripples) {
      const t = (now - ripple.at) / 700;
      ctx.beginPath();
      ctx.arc(px(ripple.x), py(ripple.y), (8 + 30 * t) * unit, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 92, 72, ${1 - t})`;
      ctx.lineWidth = 3 * unit;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(px(ripple.x), py(ripple.y), 6 * unit * (1 - t), 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 92, 72, ${0.6 * (1 - t)})`;
      ctx.fill();
    }
    this.scrolls = this.scrolls.filter((s) => now - s.at < 900);
    for (const scroll of this.scrolls) {
      const t = (now - scroll.at) / 900;
      const length = Math.hypot(scroll.dx, scroll.dy) || 1;
      const ux = scroll.dx / length;
      const uy = scroll.dy / length;
      const x = px(scroll.x);
      const y = py(scroll.y);
      const reach = (28 + 22 * t) * unit;
      ctx.save();
      ctx.globalAlpha = 1 - t;
      ctx.strokeStyle = "#5aa9ff";
      ctx.fillStyle = "#5aa9ff";
      ctx.lineWidth = 4 * unit;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + ux * reach, y + uy * reach);
      ctx.stroke();
      ctx.beginPath();
      const tipX = x + ux * (reach + 10 * unit);
      const tipY = y + uy * (reach + 10 * unit);
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(x + ux * reach - uy * 8 * unit, y + uy * reach + ux * 8 * unit);
      ctx.lineTo(x + ux * reach + uy * 8 * unit, y + uy * reach - ux * 8 * unit);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    const at = this.position(now);
    if (at) {
      const x = px(at.x);
      const y = py(at.y);
      const s = 1.35 * unit;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(s, s);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 17);
      ctx.lineTo(4.5, 13);
      ctx.lineTo(7.5, 20);
      ctx.lineTo(10.5, 18.8);
      ctx.lineTo(7.5, 12);
      ctx.lineTo(13, 12);
      ctx.closePath();
      ctx.fillStyle = "#ff5c48";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.fill();
      ctx.stroke();
      ctx.font = "600 10px system-ui, sans-serif";
      const label = "Agent";
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = "#ff5c48";
      ctx.beginPath();
      ctx.roundRect(14, 16, w, 15, 7);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, 19, 27);
      ctx.restore();
    }
  }
}

export class LiveViewer {
  readonly root: HTMLElement;
  private readonly frameCanvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly stage: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly messageBox: HTMLElement;
  private readonly messageTitle: HTMLElement;
  private readonly messageDetail: HTMLElement;
  private readonly retryButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly actionChip: HTMLElement;
  private readonly typingChip: HTMLElement;
  private readonly navChip: HTMLElement;
  /**
   * A short note at the top of the picture while the user controls the tab: that an agent
   * action still running there finishes first (the viewer takes no input until then), or,
   * briefly after Tab brings the keyboard into the picture, how to leave it.
   */
  private readonly hintChip: HTMLElement;
  private keyboardHintUntil = 0;
  /** A touch-screen hint at the top of the picture, shown until `touchHintUntil`. */
  private touchHint = "";
  private touchHintUntil = 0;
  private touchHintOffered = false;
  /** While a held finger keeps the page's left mouse button down. */
  private readonly pressChip: HTMLElement;
  /** Touch screens, while the user can use the tab: pointer mode on and off. On the picture, so the toolbar keeps its room. */
  private readonly pointerToggle: HTMLButtonElement;
  /** While two fingers zoomed the picture (!802): how far, and the whole tab again on a tap. */
  private readonly zoomReset: HTMLButtonElement;
  private readonly zoomText: HTMLElement;
  /** Touch screens, while the user controls the tab and the runtime takes it: Fit on and off (!805). */
  private readonly fitToggle: HTMLButtonElement;
  private fitOn = fitPreferred();
  /** The Fit size the relay has from this connection, and the one about to go (JSON, or "null" for none). */
  private fitSent = "null";
  private fitPending = "null";
  private fitTimer?: ReturnType<typeof setTimeout>;
  private readonly stageResize?: ResizeObserver;
  /** The pictures' size (the tab's viewport): another one is another layout, shown whole. */
  private pictureSize = "";
  /** When Tab was last pressed: focus that follows it entered the picture by keyboard. */
  private tabAt = -Infinity;
  /** Listeners outside this viewer's elements, removed on destroy. */
  private readonly outside = new AbortController();
  /** Polite screen-reader announcements: the agent's request for the tab back, notices, waiting. */
  private readonly announcer: HTMLElement;
  /** The message the announcer holds, or is about to: it is written a moment after the region is cleared. */
  private announced = "";
  private announceTimer: ReturnType<typeof setTimeout> | undefined;
  /** The announcement of the request for the tab back shown now. */
  private reclaimAnnounced = "";
  private reclaimShown = false;
  private busyShown = false;
  private readonly controlButton: HTMLButtonElement;
  /** The browser's own controls for the tab the user controls: back, forward, reload. */
  private readonly navGroup: HTMLElement;
  private readonly navButtons: Record<Navigation, HTMLButtonElement>;
  private readonly takeoverBox: HTMLElement;
  private readonly takeoverTitle: HTMLElement;
  private readonly takeoverDetail: HTMLElement;
  private readonly giveBackButton: HTMLButtonElement;
  private readonly keepButton: HTMLButtonElement;
  private readonly noticeBox: HTMLElement;
  private readonly dialogBox: HTMLElement;
  private readonly dialogIcon: SVGSVGElement;
  private readonly dialogTitle: HTMLElement;
  private readonly dialogSource: HTMLElement;
  private readonly dialogMessage: HTMLElement;
  private readonly dialogInput: HTMLInputElement;
  private readonly dialogAccept: HTMLButtonElement;
  private readonly dialogDismiss: HTMLButtonElement;
  private readonly dialogReload: HTMLButtonElement;
  private readonly dialogShow: HTMLButtonElement;
  /** A site's HTTP sign-in in the tab the user controls (sign-in-card.ts, !799). */
  private readonly signIn: SignInCard;
  private readonly input: InputCapture;
  private ws?: WebSocket;
  private pingTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private chipTimer?: ReturnType<typeof setInterval>;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private phase: ViewerDisplayState["phase"] = "connecting";
  private status?: RelayStatus;
  private endReason?: string;
  private errorText = "";
  private stopping = false;
  private destroyed = false;
  private pending?: { header: FrameHeader; image: Uint8Array<ArrayBuffer> };
  private decoding = false;
  private frame?: FrameHeader;
  private frames = 0;
  private frameEpoch = 0;
  private documentSeq = 0;
  private pinnedTabId?: string;
  private firstFrameTimer?: ReturnType<typeof setTimeout>;
  private noFrame = false;
  private overlay = new CursorOverlay();
  private raf = 0;
  private lastPublished = "";
  /** Holder of the previous status, to tell the user when control changes hands. */
  private lastHolder?: ViewerControl["holder"];
  /** The takeover tab input went to with the previous status, to tell the user when it moves to a pop-up and back. */
  private lastControlTab?: string;
  /** The dialog type of the previous status, to tell the user when a passkey prompt closed. */
  private lastDialog?: LiveDialog["type"];
  private dialogKey = "";
  private notice = "";

  private readonly options: LiveViewerOptions;

  constructor(container: HTMLElement, options: LiveViewerOptions) {
    this.options = options;
    this.root = element("div", "lv-root");
    // Toolbar: status and (while the user controls the tab) the browser's own controls,
    // then take/give back, host actions and Stop. Narrow viewers show icons only.
    const bar = element("div", "lv-bar");
    const start = element("div", "lv-bar-start");
    this.badge = element("span", "lv-badge", "Connecting");
    this.badge.setAttribute("role", "status");
    this.navGroup = element("div", "lv-nav");
    this.navGroup.setAttribute("role", "group");
    this.navGroup.setAttribute("aria-label", "Page navigation");
    this.navGroup.hidden = true;
    this.navButtons = {
      back: iconButton("lv-nav-back", "back", NAV_TEXT.back),
      forward: iconButton("lv-nav-forward", "forward", NAV_TEXT.forward),
      reload: iconButton("lv-nav-reload", "reload", NAV_TEXT.reload),
    };
    for (const [action, button] of Object.entries(this.navButtons) as [Navigation, HTMLButtonElement][]) {
      button.addEventListener("click", () => this.navigate(action));
      this.navGroup.append(button);
    }
    start.append(this.badge, this.navGroup);
    const actions = element("div", "lv-actions");
    this.controlButton = iconButton("lv-control lv-keep-label", "pointer", "Take control");
    this.controlButton.hidden = true;
    this.controlButton.addEventListener("click", () => this.toggleControl());
    actions.append(this.controlButton);
    for (const action of options.actions ?? []) actions.append(action);
    this.stopButton = iconButton("lv-stop", "stop", "Stop live view", "Ends streaming for every viewer of this browser");
    this.stopButton.addEventListener("click", () => this.stop());
    actions.append(this.stopButton);
    bar.append(start, actions);
    // The agent's request for the tab back, with Keep control and Give control back, over the top of
    // the picture (so the picture does not move under the user's pointer when it appears). While the
    // user simply controls the tab there is no banner: the bar's Give control back button and the
    // picture's frame show it. Screen readers hear the request through the announcer.
    this.takeoverBox = element("div", "lv-takeover");
    this.takeoverBox.hidden = true;
    const takeoverText = element("div", "lv-takeover-text");
    this.takeoverTitle = element("strong", "lv-takeover-title", "The agent is asking for control back");
    this.takeoverDetail = element("p", "lv-takeover-detail");
    takeoverText.append(this.takeoverTitle, this.takeoverDetail);
    const takeoverActions = element("div", "lv-takeover-actions");
    this.giveBackButton = element("button", "lv-give-back", "Give control back");
    this.giveBackButton.type = "button";
    this.giveBackButton.addEventListener("click", () => this.sendControl("release"));
    this.keepButton = element("button", "lv-keep", "Keep control");
    this.keepButton.type = "button";
    this.keepButton.addEventListener("click", () => this.sendControl("keep"));
    takeoverActions.append(this.keepButton, this.giveBackButton);
    this.takeoverBox.append(takeoverText, takeoverActions);
    this.noticeBox = element("p", "lv-notice");
    this.noticeBox.hidden = true;
    this.stage = element("div", "lv-stage");
    this.frameCanvas = element("canvas", "lv-frame");
    this.frameCanvas.setAttribute("role", "img");
    this.frameCanvas.setAttribute("aria-label", "Live view of the agent-controlled browser tab");
    this.overlayCanvas = element("canvas", "lv-overlay");
    this.overlayCanvas.setAttribute("aria-hidden", "true");
    const chips = element("div", "lv-chips");
    this.actionChip = element("span", "lv-chip lv-chip-action");
    this.typingChip = element("span", "lv-chip lv-chip-typing", "Typing…");
    this.navChip = element("span", "lv-chip lv-chip-nav", "Navigating…");
    // Screen readers hear it through the announcer.
    this.pressChip = element("span", "lv-chip lv-chip-press", "Mouse button down");
    this.pressChip.setAttribute("aria-hidden", "true");
    for (const chip of [this.actionChip, this.typingChip, this.navChip, this.pressChip]) chip.hidden = true;
    chips.append(this.pressChip, this.actionChip, this.typingChip, this.navChip);
    this.hintChip = element("span", "lv-chip lv-chip-hint");
    this.hintChip.hidden = true;
    this.pointerToggle = element("button", "lv-pointer-mode");
    this.pointerToggle.type = "button";
    this.pointerToggle.hidden = true;
    this.pointerToggle.setAttribute("aria-label", "Pointer mode");
    this.pointerToggle.setAttribute("aria-pressed", "false");
    const pointerOff = icon("close", 14);
    pointerOff.classList.add("lv-pointer-mode-off");
    this.pointerToggle.append(icon("cursor"), element("span", "lv-label", "Pointer mode"), pointerOff);
    this.pointerToggle.addEventListener("click", () => this.togglePointerMode());
    this.zoomReset = element("button", "lv-zoom-reset");
    this.zoomReset.type = "button";
    this.zoomReset.hidden = true;
    this.zoomReset.setAttribute("aria-label", "Reset zoom");
    this.zoomReset.title = "Reset zoom: show the whole tab";
    this.zoomText = element("span", "lv-zoom-level");
    this.zoomReset.append(icon("zoomOut"), this.zoomText);
    this.zoomReset.addEventListener("click", () => this.input.resetZoom());
    this.fitToggle = element("button", "lv-fit");
    this.fitToggle.type = "button";
    this.fitToggle.hidden = true;
    this.fitToggle.setAttribute("aria-label", "Fit to screen");
    this.fitToggle.append(icon("fit"));
    this.fitToggle.addEventListener("click", () => this.toggleFit());
    const touchControls = element("div", "lv-touch-controls");
    touchControls.append(this.zoomReset, this.fitToggle, this.pointerToggle);
    this.announcer = element("div", "lv-announcer");
    this.announcer.setAttribute("role", "status");
    this.announcer.setAttribute("aria-live", "polite");
    this.messageBox = element("div", "lv-message");
    this.messageBox.setAttribute("role", "status");
    this.messageBox.setAttribute("aria-live", "polite");
    this.messageTitle = element("strong", "lv-message-title");
    this.messageDetail = element("p", "lv-message-detail");
    this.retryButton = element("button", "lv-retry", "Watch again");
    this.retryButton.type = "button";
    this.retryButton.hidden = true;
    this.retryButton.addEventListener("click", () => this.restart());
    this.messageBox.append(this.messageTitle, this.messageDetail, this.retryButton);
    // A JavaScript dialog or passkey prompt of the tab the user controls: Chrome draws both
    // outside the page, so they are shown (and a dialog answered, a prompt cancelled) here.
    this.dialogBox = element("div", "lv-dialog");
    this.dialogBox.setAttribute("role", "alertdialog");
    this.dialogBox.tabIndex = -1;
    this.dialogBox.hidden = true;
    const dialogHead = element("div", "lv-dialog-head");
    this.dialogIcon = icon("passkey", 18);
    this.dialogIcon.classList.add("lv-dialog-icon");
    this.dialogTitle = element("strong", "lv-dialog-title");
    this.dialogTitle.id = `lv-dialog-${Math.random().toString(36).slice(2)}`;
    this.dialogBox.setAttribute("aria-labelledby", this.dialogTitle.id);
    dialogHead.append(this.dialogIcon, this.dialogTitle);
    this.dialogSource = element("span", "lv-dialog-source", "Message from the page");
    this.dialogMessage = element("p", "lv-dialog-message");
    this.dialogMessage.id = `${this.dialogTitle.id}-message`;
    this.dialogBox.setAttribute("aria-describedby", this.dialogMessage.id);
    this.dialogInput = element("input", "lv-dialog-input");
    this.dialogInput.type = "text";
    this.dialogInput.maxLength = MAX_DIALOG_TEXT;
    this.dialogInput.setAttribute("aria-label", "Answer for the page");
    this.dialogInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); this.answerDialog(true); } });
    const dialogActions = element("div", "lv-dialog-actions");
    this.dialogReload = element("button", "lv-dialog-reload", "Reload page");
    this.dialogReload.type = "button";
    this.dialogReload.addEventListener("click", () => this.navigate("reload"));
    // Agent tabs usually sit in the background: Chrome shows a tab's passkey prompt only while it is the active tab.
    this.dialogShow = element("button", "lv-dialog-show", "Show in browser window");
    this.dialogShow.type = "button";
    this.dialogShow.title = "Make this the active tab of its Chrome window on the browser's computer, so Chrome shows the prompt there";
    this.dialogShow.addEventListener("click", () => { if (this.navigable()) this.sendInput({ kind: "show" }); });
    this.dialogDismiss = element("button", "lv-dialog-dismiss", "Cancel");
    this.dialogDismiss.type = "button";
    this.dialogDismiss.addEventListener("click", () => this.answerDialog(false));
    this.dialogAccept = element("button", "lv-dialog-accept", "OK");
    this.dialogAccept.type = "button";
    this.dialogAccept.addEventListener("click", () => this.answerDialog(true));
    dialogActions.append(this.dialogReload, this.dialogShow, this.dialogDismiss, this.dialogAccept);
    this.dialogBox.append(dialogHead, this.dialogSource, this.dialogMessage, this.dialogInput, dialogActions);
    // Escape answers as the page's own dialog would: Cancel (or OK for a plain message); it cancels a passkey prompt.
    this.dialogBox.addEventListener("keydown", (event) => { if (event.key === "Escape" && !event.shiftKey) { event.preventDefault(); this.answerDialog(false); } });
    this.signIn = new SignInCard({
      submit: (username, password) => this.sendInput({ kind: "dialog", accept: true, username, password }),
      cancel: () => this.sendInput({ kind: "dialog", accept: false }),
    });
    // Over the picture, in this order: the agent's chips, the waiting message, the hint at the top,
    // the zoom and pointer mode, the agent's request for the tab back, then a page dialog, passkey or sign-in card.
    this.stage.append(this.frameCanvas, this.overlayCanvas, chips, this.messageBox, this.hintChip, touchControls, this.takeoverBox, this.dialogBox, this.signIn.element);
    this.input = new InputCapture({
      stage: this.stage,
      canvas: this.frameCanvas,
      // Points map through a picture of the tab the input goes to, never through another tab's.
      frame: () => this.frame && this.frame.runtimeTabId === this.status?.control?.runtimeTabId ? this.frame : undefined,
      send: (event) => this.sendInput(event),
      onTouch: (change) => this.onTouch(change),
    });
    // The touch cue goes over the picture and the agent's cursor, under everything else.
    this.overlayCanvas.after(this.input.cue);
    // Keyboard users who Tab into the picture learn how to leave it (screen readers hear it in the
    // keyboard field's name). Focus that a click, or the window regaining focus, brings shows nothing.
    const doc = this.root.ownerDocument;
    doc.addEventListener("keydown", (event) => { if (event.key === "Tab") this.tabAt = performance.now(); }, { capture: true, signal: this.outside.signal });
    this.input.keys.addEventListener("focus", () => {
      if (performance.now() - this.tabAt > 300) return;
      this.keyboardHintUntil = performance.now() + 5000;
      this.renderChips();
    });
    this.input.keys.addEventListener("blur", () => {
      this.keyboardHintUntil = 0;
      this.renderChips();
    });
    // Fit asks for the picture's size again when it changes (a rotation, the app's display mode).
    if (typeof ResizeObserver === "function") {
      this.stageResize = new ResizeObserver(() => this.syncFit());
      this.stageResize.observe(this.stage);
    }
    this.root.append(bar, this.noticeBox, this.stage, this.announcer);
    if (options.footnote !== false) {
      this.root.append(element(
        "p",
        "lv-foot",
        "Pixels, and your input while you control the tab, are relayed through the Browser MCP server and are not end-to-end encrypted. The relay records neither; viewers can capture pixels.",
      ));
    }
    container.append(this.root);
    this.chipTimer = setInterval(() => this.renderChips(), 250);
    this.render();
  }

  start() {
    if (this.destroyed || this.ws) return;
    void this.connect();
  }

  /** Ask the relay to end streaming for this browser (every viewer). */
  stop() {
    if (this.phase === "ended") return;
    this.stopping = true;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN && this.phase === "live") {
      ws.send(JSON.stringify({ type: "stop" }));
      this.render();
      // If the relay does not confirm promptly, close locally anyway.
      setTimeout(() => { if (this.ws === ws && ws.readyState !== WebSocket.CLOSED) this.end("stopped_by_viewer"); }, 3000);
    } else this.end("stopped_by_viewer");
    this.options.onStop?.();
  }

  destroy() {
    this.destroyed = true;
    this.outside.abort();
    clearInterval(this.chipTimer);
    clearTimeout(this.noticeTimer);
    clearTimeout(this.announceTimer);
    clearTimeout(this.fitTimer);
    this.stageResize?.disconnect();
    this.input.destroy();
    this.closeSocket(1000);
    cancelAnimationFrame(this.raf);
    this.root.remove();
  }

  displayState(): ViewerDisplayState {
    const awaitingFrame = this.phase === "live" && !this.stopping &&
      ["starting", "streaming"].includes(this.status?.state ?? "") && this.frames === 0;
    const [title, detail] =
      this.phase === "ended"
        ? (END_TEXT[this.endReason ?? "invalid"] ?? END_TEXT.invalid)
        : this.phase === "error"
          ? ["Can't open live view", this.errorText]
          : this.phase === "connecting"
            ? [this.attempts ? "Reconnecting…" : "Connecting…", "Opening the live-view connection."]
            : this.stopping
              ? ["Stopping…", "Ending the stream for every viewer."]
              : awaitingFrame
                ? this.noFrame
                  ? ["No frame received", "Capture has not delivered a drawable image. Reconnect this view to request a fresh stream; this does not reload or interact with the page."]
                  : ["Waiting for a frame…", "Connected to live view; waiting for the first decoded image."]
                : describe(this.status);
    const streaming = this.phase === "live" && !this.stopping && this.status?.state === "streaming" && this.status.streaming && this.frames > 0;
    const control = this.phase === "live" ? this.status?.control : undefined;
    return {
      phase: this.phase,
      state: this.phase === "live" ? (awaitingFrame ? (this.noFrame ? "no_frame" : "waiting_frame") : this.status?.state ?? "connecting") : this.phase === "ended" ? `ended:${this.endReason ?? ""}` : this.phase,
      title,
      detail,
      streaming,
      control: control ? control.holder : "none",
    };
  }

  // -------------------------------------------------------------- takeover

  /**
   * The user may send input now: they control the tab this view shows and no page
   * dialog or earlier agent action is in the way. A picture is not required, so the
   * keyboard stays with the page while it navigates; pointer input needs one (see InputCapture).
   */
  private interactive(): boolean {
    const control = this.status?.control;
    return this.phase === "live" && !this.stopping && !!control && control.holder === "user" && control.available &&
      !control.dialog && !control.busy && !!control.runtimeTabId && this.status?.runtimeTabId === control.runtimeTabId && this.acceptsTab(control.runtimeTabId);
  }

  /**
   * The user may use back, forward and reload now: as for input, except that a passkey
   * prompt or a site's sign-in does not stand in the way (a reload or navigation ends it),
   * while a page's JavaScript dialog does (it is answered first).
   */
  private navigable(): boolean {
    const control = this.status?.control;
    return this.phase === "live" && !this.stopping && !!control && control.holder === "user" && control.available && !!control.navigate &&
      (!control.dialog || control.dialog.type === "passkey" || control.dialog.type === "http_auth") && !control.busy && !!control.runtimeTabId &&
      this.status?.runtimeTabId === control.runtimeTabId && this.acceptsTab(control.runtimeTabId);
  }

  private navigate(action: Navigation) {
    if (this.navigable()) this.sendInput({ kind: "navigate", action });
  }

  /** Pointer mode on or off (the button on the picture, on touch screens). */
  private togglePointerMode() {
    if (!this.interactive()) return;
    const on = !this.input.pointerMode;
    this.input.setPointerMode(on);
    if (on && firstTime(POINTER_HINT_KEY)) this.showTouchHint(POINTER_HINT);
    else {
      if (!on && this.touchHint === POINTER_HINT) this.touchHintUntil = 0;
      this.announce(on ? POINTER_ON_TEXT : POINTER_OFF_TEXT);
    }
    this.renderTakeover();
    this.renderChips();
  }

  private showTouchHint(text: string) {
    this.touchHint = text;
    this.touchHintUntil = performance.now() + TOUCH_HINT_MS;
    this.announce(text);
  }

  /**
   * Fit can apply: a touch screen, the user controls the tab this view shows (the relay says so
   * only to viewers that show it) and the runtime takes it. Not tied to the stream, so a pop-up
   * attaching or a stream that hiccups does not lay the page out twice.
   */
  private fitApplies(): boolean {
    const control = this.status?.control;
    return this.phase === "live" && !this.stopping && control?.holder === "user" && !!control.fit && this.input.touchScreen;
  }

  /** Fit on or off (the phone button on the picture), remembered on this device. */
  private toggleFit() {
    if (!this.fitApplies()) return;
    this.fitOn = !this.fitOn;
    rememberFit(this.fitOn);
    // Another layout: the whole tab again.
    this.input.resetZoom();
    this.announce(this.fitOn ? FIT_ON_TEXT : FIT_OFF_TEXT);
    this.renderTakeover();
  }

  /** The Fit size to ask for now: the picture's, while Fit applies, or "null" for none. */
  private fitWanted(): string {
    if (!this.fitOn || !this.fitApplies()) return "null";
    const { clientWidth: width, clientHeight: height } = this.stage;
    // Not laid out (hidden): keep asking for what was asked.
    if (!width || !height) return this.fitPending;
    const size = (value: number) => Math.min(MAX_FIT_DIMENSION, Math.max(MIN_FIT_PX, Math.round(value)));
    return JSON.stringify({ width: size(width), height: size(height) } satisfies FitViewport);
  }

  /**
   * Ask the relay for the Fit size once it has held for FIT_SETTLE_MS, and only when it changed.
   * Sizes go only to a relay that said the runtime takes them (an older relay closes the socket on
   * a message it does not know), and "null" only after a size went on this connection.
   */
  private syncFit() {
    const want = this.fitWanted();
    if (want === this.fitPending) return;
    this.fitPending = want;
    clearTimeout(this.fitTimer);
    this.fitTimer = undefined;
    if (want === this.fitSent) return;
    this.fitTimer = setTimeout(() => {
      this.fitTimer = undefined;
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || this.phase !== "live" || this.fitPending !== want) return;
      ws.send(JSON.stringify({ type: "fit", viewport: want === "null" ? null : JSON.parse(want) as FitViewport }));
      this.fitSent = want;
    }, FIT_SETTLE_MS);
  }

  /** A new connection, or control back with the agent: the relay holds no Fit size from this view. */
  private forgetFit() {
    clearTimeout(this.fitTimer);
    this.fitTimer = undefined;
    this.fitSent = this.fitPending = "null";
  }

  /** Touch on the picture changed what to show: a touch screen turned up, a held finger pressed or let go of the mouse button, or two fingers zoomed the picture. */
  private onTouch(change: TouchChange) {
    if (change === "touched") { this.render(); return; }
    if (change === "zoomed") { this.renderZoom(); return; }
    if (change === "pressed") {
      // Found it: the hint goes.
      if (this.touchHint === TOUCH_HINT) this.touchHintUntil = 0;
      this.announce(PRESS_TEXT);
    } else this.unannounce(PRESS_TEXT);
    this.renderChips();
  }

  private toggleControl() {
    const control = this.status?.control;
    if (!control) return;
    if (control.holder === "user") this.sendControl("release");
    else if (this.status?.runtimeTabId) this.sendControl("take", this.status.runtimeTabId);
  }

  private sendControl(action: "take" | "release" | "keep", runtimeTabId = this.status?.control?.runtimeTabId) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.phase !== "live") return;
    ws.send(JSON.stringify({ type: "control", action, ...(runtimeTabId ? { runtimeTabId } : {}) }));
  }

  private sendInput(event: LiveInputEvent) {
    const ws = this.ws;
    const control = this.status?.control;
    // Dialog answers go out while a dialog blocks other input; releases always do, so nothing stays pressed.
    const allowed = event.kind === "dialog" || event.kind === "release" || (event.kind === "navigate" || event.kind === "show" ? this.navigable() : this.interactive());
    if (!ws || ws.readyState !== WebSocket.OPEN || !control?.runtimeTabId || control.holder !== "user" || !allowed) return;
    // Keep the socket's own buffer small: pointer moves are the first to go under pressure.
    if (ws.bufferedAmount > 256 * 1024 && event.kind === "mouse" && event.type === "move") return;
    ws.send(JSON.stringify({ type: "input", runtimeTabId: control.runtimeTabId, event }));
  }

  private answerDialog(accept: boolean) {
    const dialog = this.status?.control?.dialog;
    if (!dialog) return;
    let text = this.dialogInput.value;
    // At most MAX_DIALOG_TEXT code units, without leaving half of a surrogate pair.
    if (text.length > MAX_DIALOG_TEXT) text = text.slice(0, /[\ud800-\udbff]/.test(text[MAX_DIALOG_TEXT - 1] ?? "") ? MAX_DIALOG_TEXT - 1 : MAX_DIALOG_TEXT);
    this.sendInput({ kind: "dialog", accept, ...(accept && dialog.type === "prompt" ? { text } : {}) });
  }

  private showNotice(text: string) {
    this.notice = text;
    this.announce(text);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => { this.notice = ""; this.render(); }, 8000);
  }

  /**
   * Tell screen readers through one live region that is always present: one that appears with
   * its text already in it (a banner, a notice) is not reliably announced. The region is cleared
   * first and written a moment later, so a message identical to the previous one is announced too.
   */
  private announce(text: string) {
    this.announced = text;
    clearTimeout(this.announceTimer);
    this.announcer.textContent = "";
    if (text) this.announceTimer = setTimeout(() => { this.announcer.textContent = text; }, 100);
  }

  /** Once what a message describes is over, clear it, unless something newer was announced since. */
  private unannounce(text: string) {
    if (text && this.announced === text) this.announce("");
  }

  /** Tell the user when control changes hands, or moves to a page the tab opened and back; called for every status. */
  private noteControl(control: ViewerControl | undefined) {
    const holder = control?.holder;
    const tab = holder === "user" ? control?.runtimeTabId : undefined;
    const dialog = holder === "user" ? control?.dialog?.type : undefined;
    // Each takeover starts without pointer mode and without an old touch hint.
    if ((holder === "user") !== (this.lastHolder === "user")) {
      this.input.setPointerMode(false);
      this.touchHintUntil = 0;
    }
    // Each takeover, and each tab of it (a pop-up, and back), starts with the whole picture.
    if ((holder === "user") !== (this.lastHolder === "user") || tab !== this.lastControlTab) this.input.resetZoom();
    // The relay forgets every Fit size when control returns to the agent.
    if (holder !== "user") this.forgetFit();
    if (this.lastHolder === "user" && holder === "agent") this.showNotice(control?.ended ? CONTROL_ENDED[control.ended] ?? "Control returned to the agent." : "Control returned to the agent.");
    else if (holder === "user" && this.lastHolder !== "user") { this.notice = ""; clearTimeout(this.noticeTimer); }
    else if (holder === "user" && tab && this.lastControlTab && tab !== this.lastControlTab && control?.tabs) {
      const tabs = control.tabs;
      this.showNotice(!tabs.includes(this.lastControlTab) || tabs.indexOf(tab) < tabs.indexOf(this.lastControlTab)
        ? "Live view is back on the tab that opened the window."
        : "The page opened a new window (for example to sign in). Live view and your control moved to it, and come back when it closes.");
    } else if (holder === "user" && this.lastDialog === "passkey" && dialog !== "passkey" && tab === this.lastControlTab)
      this.showNotice("The passkey prompt closed. You can use the page again.");
    this.lastHolder = holder;
    this.lastControlTab = tab;
    this.lastDialog = dialog;
  }

  private renderTakeover() {
    const control = this.phase === "live" && !this.stopping ? this.status?.control : undefined;
    const user = control?.holder === "user";
    // Control button: take control of the streamed tab, or give it back.
    this.controlButton.hidden = !control;
    if (control) {
      setButton(this.controlButton, user
        ? { label: "Give control back", title: "Return the tab to the agent", icon: "giveBack" }
        : { label: "Take control", title: control.available ? "Pause the agent in this tab and use it yourself" : "Available while the stream shows the agent's tab", icon: "pointer" });
      this.controlButton.dataset.holder = control.holder;
      this.controlButton.disabled = !user && !(control.available && this.frames > 0);
    }
    // The browser's own controls, for the tab the user controls.
    this.navGroup.hidden = !(user && control?.navigate);
    const navigable = this.navigable();
    for (const button of Object.values(this.navButtons)) button.disabled = !navigable;
    this.root.dataset.control = user ? "user" : control ? "agent" : "none";
    // Only the agent's request for the tab back gets a banner (see the constructor).
    const reclaim = user ? control?.reclaim : undefined;
    this.takeoverBox.hidden = !reclaim;
    if (reclaim) {
      this.takeoverDetail.textContent = `${reclaim.reason ? `“${reclaim.reason}” ` : ""}Control returns to the agent after ${Math.round(reclaim.idleMs / 1000)} seconds without input from you, unless you keep it.`;
      if (!this.reclaimShown) this.announce(this.reclaimAnnounced = `The agent is asking for control back. ${this.takeoverDetail.textContent}`);
    } else if (this.reclaimShown) this.unannounce(this.reclaimAnnounced);
    this.reclaimShown = !!reclaim;
    // An agent action that was already running in the tab finishes before the viewer takes the user's input.
    const busy = user && !!control?.busy;
    if (busy && !this.busyShown) this.announce(BUSY_HINT);
    else if (!busy && this.busyShown) {
      if (user) this.announce(READY_TEXT);
      else this.unannounce(BUSY_HINT);
    }
    this.busyShown = busy;
    // The page's JavaScript dialog or passkey prompt, shown here. A site's sign-in has a card of its
    // own, shown also before the first picture: Chrome may send none while the sign-in holds a navigation.
    const shown = user ? control?.dialog : undefined;
    this.signIn.render(shown?.type === "http_auth" ? shown : undefined, this.phase === "live" && !this.stopping);
    const dialog = control?.available && shown?.type !== "http_auth" ? shown : undefined;
    this.dialogBox.hidden = !dialog;
    if (dialog) {
      const key = JSON.stringify(dialog);
      if (key !== this.dialogKey) {
        this.dialogKey = key;
        this.dialogBox.dataset.type = dialog.type;
        if (dialog.type === "passkey") {
          // Completing it needs the browser's computer; from here the user can only cancel it (or reload).
          this.dialogIcon.style.display = "";
          this.dialogTitle.textContent = dialog.request === "create" ? "The page wants to create a passkey" : "The page asks for a passkey";
          this.dialogSource.textContent = hostOf(dialog.origin) ?? "Passkey prompt";
          this.dialogMessage.textContent = PASSKEY_TEXT;
          this.dialogMessage.hidden = false;
          this.dialogInput.hidden = true;
          this.dialogAccept.hidden = true;
          this.dialogDismiss.textContent = "Cancel passkey prompt";
          this.dialogDismiss.hidden = false;
          this.dialogBox.focus({ preventScroll: true });
        } else {
          const text = DIALOG_TEXT[dialog.type as keyof typeof DIALOG_TEXT] ?? DIALOG_TEXT.alert;
          this.dialogIcon.style.display = "none";
          this.dialogTitle.textContent = text.title;
          this.dialogSource.textContent = "Message from the page";
          this.dialogMessage.textContent = dialog.message;
          this.dialogMessage.hidden = !dialog.message;
          this.dialogInput.hidden = dialog.type !== "prompt";
          this.dialogInput.value = dialog.defaultValue ?? "";
          this.dialogAccept.textContent = text.accept;
          this.dialogAccept.hidden = false;
          this.dialogDismiss.textContent = text.dismiss ?? "";
          this.dialogDismiss.hidden = !text.dismiss;
          // A stray Enter or Space must not confirm: focus the answer field, or Cancel (Stay) where there is one.
          (dialog.type === "prompt" ? this.dialogInput : text.dismiss ? this.dialogDismiss : this.dialogAccept).focus({ preventScroll: true });
        }
      }
      this.dialogReload.hidden = dialog.type !== "passkey" || !control?.navigate;
      this.dialogShow.hidden = dialog.type !== "passkey" || !control?.navigate;
      this.dialogReload.disabled = this.dialogShow.disabled = !navigable;
    } else this.dialogKey = "";
    this.noticeBox.hidden = !this.notice;
    this.noticeBox.textContent = this.notice;
    const interactive = this.interactive();
    this.input.setEnabled(interactive);
    this.stage.classList.toggle("lv-interactive", interactive);
    this.frameCanvas.setAttribute("aria-label", interactive ? "Live browser tab you control: click to use it" : "Live view of the agent-controlled browser tab");
    // Touch screens: pointer mode, while the user can use the tab and its picture shows.
    const touch = interactive && this.input.touchScreen && this.messageBox.hidden;
    const pointing = this.input.pointerMode;
    this.pointerToggle.hidden = !touch;
    this.pointerToggle.setAttribute("aria-pressed", String(pointing));
    this.pointerToggle.title = pointing
      ? "Pointer mode is on: one finger moves the mouse pointer without clicking. Turn it off to scroll"
      : "Pointer mode: one finger moves the mouse pointer without clicking, for what the page shows on hover";
    if (touch && !this.touchHintOffered) {
      this.touchHintOffered = true;
      if (firstTime(TOUCH_HINT_KEY)) this.showTouchHint(TOUCH_HINT);
    }
    // Fit: the tab laid out at the picture's size, which then takes the height the page gives it. It
    // stays while a dialog or sign-in card is open; its button shows with pointer mode's.
    const fit = this.fitApplies();
    this.fitToggle.hidden = !(fit && touch);
    this.fitToggle.setAttribute("aria-pressed", String(this.fitOn));
    this.fitToggle.title = this.fitOn
      ? "Fit is on: the tab is laid out at this screen's size while you control it. Turn it off to see the tab at its own size"
      : "Fit to screen: lay the tab out at this screen's size while you control it";
    this.stage.toggleAttribute("data-fit", fit && this.fitOn);
    this.syncFit();
    this.renderZoom();
  }

  /** While two fingers zoomed the picture: how far (to a tenth), with a tap to show the whole tab again. */
  private renderZoom() {
    const level = this.input.zoomLevel;
    // Not while a site's sign-in card covers the picture: on a phone it would sit under the card's buttons.
    this.zoomReset.hidden = !(level > 1) || !this.signIn.element.hidden;
    const text = `${Math.round(level * 10) / 10}×`;
    if (this.zoomText.textContent !== text) this.zoomText.textContent = text;
  }

  // ---------------------------------------------------------------- socket

  private restart() {
    this.attempts = 0;
    this.endReason = undefined;
    this.errorText = "";
    this.stopping = false;
    this.status = undefined;
    this.closeSocket(1000);
    void this.connect();
  }

  private async connect() {
    // Let a synchronous mount/unmount (e.g. React StrictMode) cancel before a ticket is minted.
    await Promise.resolve();
    if (this.destroyed) return;
    clearTimeout(this.reconnectTimer);
    this.phase = "connecting";
    this.status = undefined;
    this.pinnedTabId = undefined;
    this.clearFrames();
    this.render();
    let grant: TicketGrant;
    try {
      // A fresh single-use ticket for every connection (never reused or stored).
      grant = checkGrant(await this.options.getTicket());
    } catch (error) {
      if (this.destroyed) return;
      this.phase = "error";
      this.errorText = error instanceof Error ? error.message : "Could not get a view ticket.";
      this.render();
      return;
    }
    if (this.destroyed || this.phase !== "connecting") return;
    const ws = new WebSocket(grant.relayUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.endReason = undefined;
    this.forgetFit();
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", ticket: grant.ticket }));
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === "string") this.onText(event.data);
      else if (event.data instanceof ArrayBuffer) this.onFrame(event.data);
    };
    ws.onerror = () => {};
    ws.onclose = (event) => { if (this.ws === ws) this.onClose(event.code); };
  }

  private closeSocket(code: number) {
    this.clearFrames();
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    ws.onclose = null;
    ws.onmessage = null;
    try { ws.close(code); } catch { /* closed */ }
  }

  private end(reason: string) {
    this.closeSocket(1000);
    this.phase = "ended";
    this.endReason = reason;
    this.stopping = false;
    this.render();
  }

  private onClose(code: number) {
    this.clearFrames();
    clearInterval(this.pingTimer);
    this.ws = undefined;
    if (this.destroyed) return;
    if (this.endReason || this.stopping || FINAL_CODES.has(code)) {
      const reason =
        this.endReason ??
        (this.stopping ? "stopped_by_viewer" : code === 4401 ? "unauthorized" : code === 4429 ? "too_many" : "invalid");
      this.end(reason);
      return;
    }
    if (this.attempts >= MAX_RECONNECTS) { this.end("unreachable"); return; }
    const delay = Math.min(15_000, 1000 * 2 ** this.attempts++);
    this.phase = "connecting";
    this.render();
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  private onText(data: string) {
    let message: RelayMessage;
    try { message = JSON.parse(data) as RelayMessage; } catch { return; }
    switch (message.type) {
      case "ready":
        this.pinnedTabId = message.runtimeTabId;
        this.phase = "live";
        this.attempts = 0;
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) this.ws.send('{"type":"ping"}');
        }, PING_MS);
        break;
      case "status": {
        const previous = this.status;
        if (message.runtimeTabId !== previous?.runtimeTabId ||
          (!["streaming", "not_visible"].includes(message.state) && message.state !== previous?.state) ||
          (!message.streaming && previous?.streaming)) this.clearFrames();
        this.status = message;
        this.noteControl(message.control);
        break;
      }
      case "control_refused":
        this.showNotice(CONTROL_REFUSED[message.code] ?? "Taking control is not possible right now.");
        break;
      case "event":
        if (!this.acceptsTab(message.event.runtimeTabId)) return;
        if (message.event.navSeq < this.documentSeq) return;
        if (message.event.type === "navigation" || message.event.navSeq > this.documentSeq) {
          this.clearFrames(message.event.navSeq);
          this.render();
        }
        this.overlay.handle(message.event, performance.now());
        this.renderChips();
        this.animate();
        return;
      case "end":
        this.end(typeof message.reason === "string" ? message.reason : "invalid");
        return;
      default:
        return;
    }
    this.render();
  }

  // ---------------------------------------------------------------- frames

  /** This view shows the tab now: the stream is on it and the view is not pinned to another. */
  private acceptsTab(tabId: string) {
    return this.phase === "live" && !!this.status && this.status.optedIn &&
      this.status.connected && this.status.capable &&
      ["streaming", "not_visible"].includes(this.status.state) &&
      this.pinnedTo(tabId) && this.status.runtimeTabId === tabId;
  }

  /** A view pinned to one tab also shows the pages that tab opened while the user controls it. */
  private pinnedTo(tabId: string) {
    if (this.pinnedTabId === undefined || this.pinnedTabId === tabId) return true;
    const tabs = this.status?.control?.tabs;
    return !!tabs && tabs.includes(this.pinnedTabId) && tabs.includes(tabId);
  }

  /** Drop pixels and invalidate in-flight decodes across document/session boundaries. */
  private clearFrames(navSeq = 0) {
    this.frameEpoch++;
    this.documentSeq = navSeq;
    this.pending = undefined;
    this.frame = undefined;
    this.frames = 0;
    this.root.dataset.frames = "0";
    this.overlay = new CursorOverlay();
    this.overlay.navSeq = navSeq;
    for (const canvas of [this.frameCanvas, this.overlayCanvas]) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    // No picture: no touch cue either, until the next one.
    this.input.relayout();
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = undefined;
    this.noFrame = false;
  }

  private updateFirstFrameWait() {
    const waiting = this.phase === "live" && !this.stopping && this.frames === 0 &&
      ["starting", "streaming"].includes(this.status?.state ?? "");
    if (!waiting) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = undefined;
      this.noFrame = false;
    } else if (!this.firstFrameTimer && !this.noFrame) {
      this.firstFrameTimer = setTimeout(() => {
        this.firstFrameTimer = undefined;
        this.noFrame = true;
        this.render();
      }, FIRST_FRAME_MS);
    }
  }

  private onFrame(data: ArrayBuffer) {
    const frame = parseFrame(data);
    if (!frame || !this.acceptsTab(frame.header.runtimeTabId) || frame.header.navSeq < this.documentSeq) return;
    if (frame.header.navSeq > this.documentSeq) this.clearFrames(frame.header.navSeq);
    this.pending = frame; // only the newest frame is decoded
    if (!this.decoding) void this.decodeLoop();
  }

  private async decodeLoop() {
    this.decoding = true;
    try {
      while (this.pending && !this.destroyed) {
        const { header, image } = this.pending;
        const epoch = this.frameEpoch;
        this.pending = undefined;
        let bitmap: ImageBitmap;
        try {
          bitmap = await createImageBitmap(new Blob([image], { type: "image/jpeg" }));
        } catch { continue; }
        if (this.destroyed) { bitmap.close(); break; }
        if (epoch !== this.frameEpoch || !this.acceptsTab(header.runtimeTabId)) { bitmap.close(); continue; }
        this.drawFrame(bitmap, header);
      }
    } finally { this.decoding = false; }
  }

  private drawFrame(bitmap: ImageBitmap, header: FrameHeader) {
    const canvas = this.frameCanvas;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = this.overlayCanvas.width = bitmap.width;
      canvas.height = this.overlayCanvas.height = bitmap.height;
      this.stage.style.setProperty("--lv-aspect", `${bitmap.width} / ${bitmap.height}`);
    }
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    // A picture of another size is another layout (Fit on or off, a rotation): the whole tab again.
    const size = `${Math.round(header.deviceWidth)}x${Math.round(header.deviceHeight)}`;
    if (size !== this.pictureSize) {
      if (this.pictureSize) this.input.resetZoom();
      this.pictureSize = size;
    }
    this.frame = header;
    this.overlay.document(header.navSeq);
    this.frames++;
    this.root.dataset.frames = String(this.frames);
    if (this.frames === 1) this.render();
    this.drawOverlay();
    this.input.relayout();
  }

  private drawOverlay() {
    const ctx = this.overlayCanvas.getContext("2d");
    if (!ctx || !this.frame) return;
    this.overlay.draw(ctx, this.frame, this.overlayCanvas.width, this.overlayCanvas.height, performance.now());
  }

  private animate() {
    if (this.raf) return;
    const step = () => {
      this.raf = 0;
      this.drawOverlay();
      if (this.overlay.animating(performance.now()) && !this.destroyed) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  // ---------------------------------------------------------------- render

  private renderChips() {
    const now = performance.now();
    const live = this.phase === "live";
    const action = this.overlay.action;
    const actionVisible = live && !!action && (action.phase === "start" ? now - action.at < 60_000 : now - action.at < (action.ok === false ? 3000 : 1500));
    this.actionChip.hidden = !actionVisible;
    if (action && actionVisible) {
      this.actionChip.textContent = action.phase === "start" ? `▶ ${toolLabel(action.tool)}` : action.ok === false ? `✕ ${toolLabel(action.tool)} failed` : `✓ ${toolLabel(action.tool)}`;
      this.actionChip.dataset.phase = action.phase === "start" ? "start" : action.ok === false ? "failed" : "done";
    }
    this.typingChip.hidden = !(live && this.overlay.typingUntil > now);
    this.navChip.hidden = !(live && this.overlay.navigatingUntil > now);
    this.pressChip.hidden = !(live && this.input.pressing);
    const control = this.status?.control;
    const busy = live && !this.stopping && control?.holder === "user" && !!control.busy;
    const keyboard = this.keyboardHintUntil > now && document.activeElement === this.input.keys && this.interactive();
    const touch = this.touchHintUntil > now && this.interactive() ? this.touchHint : "";
    const hint = busy ? BUSY_HINT : keyboard ? KEYBOARD_HINT : touch;
    this.hintChip.hidden = !hint;
    if (this.hintChip.textContent !== hint) this.hintChip.textContent = hint;
  }

  private render() {
    this.updateFirstFrameWait();
    const display = this.displayState();
    const status = this.status;
    this.root.dataset.state = display.state;
    this.root.dataset.phase = display.phase;
    const badge =
      display.phase === "ended" || display.phase === "error"
        ? ["ended", "Ended"]
        : display.phase === "connecting"
          ? ["connecting", display.title.replace("…", "")]
          : display.streaming
            ? ["live", "LIVE"]
            : status?.state === "not_visible"
              ? ["paused", "Paused · not visible"]
              : ["waiting", display.title];
    this.badge.dataset.state = badge[0]!;
    this.badge.textContent = badge[1]!;
    const showMessage = !display.streaming || this.frames === 0;
    this.messageBox.hidden = !showMessage;
    this.messageBox.dataset.overlay = this.frames > 0 ? "dim" : "solid";
    this.messageTitle.textContent = display.title;
    this.messageDetail.textContent = status?.state === "not_visible" && this.frames === 0
      ? "The agent's tab is hidden or its window is minimized. No picture has been received for this view."
      : display.detail;
    this.retryButton.hidden = !(display.phase === "ended" || display.phase === "error" || display.state === "no_frame");
    this.retryButton.textContent = display.state === "no_frame" ? "Reconnect view" : "Watch again";
    this.stopButton.disabled = display.phase === "ended" || display.phase === "error" || this.stopping;
    this.stopButton.hidden = display.phase === "ended" || display.phase === "error";
    this.renderChips();
    this.renderTakeover();
    const key = JSON.stringify(display);
    if (key !== this.lastPublished) {
      this.lastPublished = key;
      this.options.onStateChange?.(display);
    }
  }
}
