/**
 * Live-view relay protocol, viewer side. Mirrors `backend/live-wire.ts`.
 * The native runtime advertises support through capability negotiation.
 *
 * Viewer -> relay: `{type:'auth', ticket}` first, then `{type:'ping'}`,
 * `{type:'stop'}`, takeover requests `{type:'control', action, runtimeTabId?}`
 * and, while the user controls the tab, `{type:'input', runtimeTabId, event}` and,
 * when the relay says the runtime takes it (`control.fit`), `{type:'fit', viewport}`
 * (this viewer's Fit size, or null). The relay closes the socket on any other message.
 * The relay sends `ready`, `status`, `event`, `pong`, `end`, `control_refused`
 * text messages and binary frames: a 176-byte little-endian header followed by
 * JPEG bytes.
 */
export const LIVE_FRAME_MAGIC = 0xb7;
export const LIVE_FRAME_VERSION = 2;
export const LIVE_FRAME_HEADER_BYTES = 176;

export type FrameHeader = {
  runtimeTabId: string;
  navSeq: number;
  frameSeq: number;
  timestamp: number;
  deviceWidth: number;
  deviceHeight: number;
  pageScaleFactor: number;
  offsetTop: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
};

export function parseFrame(
  data: ArrayBuffer,
): { header: FrameHeader; image: Uint8Array<ArrayBuffer> } | null {
  if (data.byteLength < LIVE_FRAME_HEADER_BYTES + 2) return null;
  const view = new DataView(data);
  if (
    view.getUint8(0) !== LIVE_FRAME_MAGIC ||
    view.getUint8(1) !== LIVE_FRAME_VERSION
  )
    return null;
  const headerBytes = view.getUint16(2, true);
  if (headerBytes !== LIVE_FRAME_HEADER_BYTES || headerBytes >= data.byteLength)
    return null;
  const idLength = view.getUint16(4, true);
  if (idLength < 1 || idLength > 128 || view.getUint16(6, true) !== 0) return null;
  const idBytes = new Uint8Array(data, 48, 128);
  if (idBytes.subarray(idLength).some((byte) => byte !== 0)) return null;
  let runtimeTabId: string;
  try { runtimeTabId = new TextDecoder("utf-8", { fatal: true }).decode(idBytes.subarray(0, idLength)); }
  catch { return null; }
  if (!runtimeTabId || /[\u0000-\u001f\u007f]/.test(runtimeTabId)) return null;
  const header: FrameHeader = {
    runtimeTabId,
    navSeq: view.getUint32(8, true),
    frameSeq: view.getUint32(12, true),
    timestamp: view.getFloat64(16, true),
    deviceWidth: view.getFloat32(24, true),
    deviceHeight: view.getFloat32(28, true),
    pageScaleFactor: view.getFloat32(32, true),
    offsetTop: view.getFloat32(36, true),
    scrollOffsetX: view.getFloat32(40, true),
    scrollOffsetY: view.getFloat32(44, true),
  };
  if (!Object.values(header).every((value) => typeof value === "string" || Number.isFinite(value)) || !(header.deviceWidth > 0) || !(header.deviceHeight > 0) || !(header.pageScaleFactor > 0)) return null;
  return { header, image: new Uint8Array(data, headerBytes) };
}

export type LiveCursorEvent = { runtimeTabId: string; navSeq: number; at: number } & (
  | { type: "pointer"; x: number; y: number }
  | {
      type: "click";
      x: number;
      y: number;
      button: "left" | "middle" | "right";
    }
  | { type: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "typing" }
  | { type: "action"; tool: string; phase: "start" | "end"; ok?: boolean }
  | { type: "navigation" }
);

export type ViewerState =
  | "offline"
  | "unsupported"
  | "waiting_opt_in"
  | "other_tab"
  | "disabled"
  | "idle"
  | "starting"
  | "streaming"
  | "not_visible"
  | "blocked"
  | "stopped";

export type RelayStatus = {
  type: "status";
  state: ViewerState;
  optedIn: boolean;
  capable: boolean;
  connected: boolean;
  streaming: boolean;
  viewers: number;
  runtimeTabId?: string;
  detail?: string;
  /** Takeover; absent when the runtime cannot hand control to viewers. */
  control?: ViewerControl;
};

/**
 * A dialog Chrome draws outside the page: a JavaScript dialog (page text), a passkey prompt
 * (`passkey`: the page asked to sign in with a passkey, `request` get, or to create one, `create`;
 * `origin` is the tab's origin), or a site's HTTP sign-in (`http_auth`: `origin` is the server
 * that asks, `realm` its own text, `scheme` basic or digest, `frame` whether a frame in the page
 * asks, `attempt` counts rejected answers). Live view cannot show them, so the viewer does.
 */
export type LiveDialog = {
  type: "alert" | "confirm" | "prompt" | "beforeunload" | "passkey" | "http_auth";
  message: string;
  defaultValue?: string;
  request?: "get" | "create";
  origin?: string;
  realm?: string;
  scheme?: "basic" | "digest";
  frame?: "main" | "iframe";
  attempt?: number;
};
export type ControlEndReason =
  | "user_released"
  | "reclaim_accepted"
  | "reclaim_timeout"
  | "agent_reclaimed"
  | "tab_closed"
  | "live_view_stopped"
  | "runtime_changed"
  | "revoked"
  | "unavailable";
/** Takeover state as this viewer sees it. */
export type ViewerControl = {
  /** Take control now (holder agent) or send input now (holder user). */
  available: boolean;
  holder: "agent" | "user";
  /** The tab the user controls now: it streams and receives input (holder user). */
  runtimeTabId?: string;
  /** Every tab of the takeover: the tab handed over, then pages it opened, such as a sign-in pop-up. */
  tabs?: string[];
  by?: "user" | "agent";
  /** An agent action begun before the takeover still runs in the tab; the user can act once it finishes. */
  busy?: boolean;
  reclaim?: { reason?: string; idleMs: number };
  dialog?: LiveDialog;
  /** The runtime takes back, forward and reload from the user in control. */
  navigate?: boolean;
  /** The runtime lays the tab out at this viewer's size while the user controls it, when the viewer asks (Fit). */
  fit?: boolean;
  ended?: ControlEndReason;
};
/** A Fit size in CSS pixels: integers, at most browser_set_viewport's maximum. */
export type FitViewport = { width: number; height: number };
export const MAX_FIT_DIMENSION = 4096;

/** Modifier bitmask (Chrome DevTools protocol order). */
export const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
export type MouseButton = "left" | "middle" | "right";
/** Takeover input; coordinates are viewport CSS pixels of the controlled tab. */
export type LiveInputEvent =
  | { kind: "mouse"; type: "move" | "down" | "up"; x: number; y: number; button: MouseButton; clickCount: number; modifiers: number; mac: boolean }
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers: number; mac: boolean }
  | { kind: "key"; type: "down" | "up"; key: string; code: string; modifiers: number; repeat: boolean; mac: boolean }
  | { kind: "text"; text: string }
  | { kind: "release" }
  /** A dialog's answer; an HTTP sign-in's carries the username and password the user typed (accept only). */
  | { kind: "dialog"; accept: boolean; text?: string; username?: string; password?: string }
  | { kind: "navigate"; action: Navigation }
  | { kind: "show" };
export type Navigation = "reload" | "back" | "forward";
/** Largest text in one input event (UTF-16 code units); longer text is split. */
export const MAX_INPUT_TEXT = 200;
/** Longest text pasted in one go. */
export const MAX_PASTE_TEXT = 4000;
/** Longest answer to a page's prompt dialog (UTF-16 code units). */
export const MAX_DIALOG_TEXT = 500;
/** Longest username and password of an HTTP sign-in (UTF-16 code units; the relay refuses longer). */
export const MAX_SIGN_IN_USERNAME = 256;
export const MAX_SIGN_IN_PASSWORD = 512;

export type RelayMessage =
  | { type: "ready"; browserId: string; runtimeTabId?: string }
  | RelayStatus
  | { type: "event"; event: LiveCursorEvent }
  | { type: "pong" }
  | { type: "end"; reason: string }
  | { type: "control_refused"; code: string };

export type TicketGrant = { ticket: string; relayUrl: string; expiresAt: string };

const TICKET = /^lvt_[A-Za-z0-9_-]{43}$/;

/** Validate a ticket grant (from the dashboard API or the MCP app-only tool). */
export function checkGrant(value: unknown): TicketGrant {
  const grant = value as Partial<TicketGrant> | null;
  if (
    !grant ||
    typeof grant.ticket !== "string" ||
    !TICKET.test(grant.ticket) ||
    typeof grant.relayUrl !== "string" ||
    typeof grant.expiresAt !== "string"
  )
    throw new Error("The server returned an invalid view ticket.");
  const url = new URL(grant.relayUrl);
  // Tickets travel in the first message, never in URLs.
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error("The server returned an invalid relay address.");
  return { ticket: grant.ticket, relayUrl: url.href, expiresAt: grant.expiresAt };
}
