/**
 * Live-view wire format, server side (browser-mcp#1).
 *
 * Media socket (`/ws/browser/media`, runtime -> server):
 * - First text frame `{type:'auth', token:'br_…'}`; server answers `{type:'ready'}`.
 * - Binary frames: a version 2 fixed 176-byte little-endian header followed by the JPEG
 *   bytes Chrome produced (`Page.screencastFrame`). The relay validates the
 *   header and the JPEG start-of-image marker, then forwards the bytes
 *   unchanged. It never decodes, transcodes, stores or logs them.
 * - Text frames `{type:'event', event}` (agent cursor/action metadata, never
 *   typed text, key values, URLs or page content) and `{type:'ping'}`.
 *
 * Viewer socket (`/ws/watch`, any origin, ticket authority only):
 * - First text frame `{type:'auth', ticket:'lvt_…'}`; then only `{type:'ping'}`,
 *   `{type:'stop'}`, takeover requests `{type:'control', action, runtimeTabId?}` and,
 *   while the user controls the tab, `{type:'input', runtimeTabId, event}` (pointer,
 *   wheel, keyboard and text input, dialog answers, and back/forward/reload) and, with
 *   a runtime that takes it, `{type:'fit', viewport}` (the viewer's Fit size, or null).
 *   Anything else closes the socket.
 * - Server -> viewer: `ready`, `status`, `event`, `pong`, `end`, `control_refused`
 *   text frames and binary frames in the same format as above.
 *
 * Takeover input is forwarded to the runtime on its control socket as
 * `{type:'input', runtimeTabId, event}` after `sanitizeLiveInput` rebuilt it. The Fit
 * size in effect travels in the `control` frame (`viewport`, live-fit.v1).
 *
 * Keep in sync with `cli/src/live/wire.ts` (encoder) and
 * `frontend/src/watch/wire.ts` (viewer parser). Verify live-view behavior
 * manually through the real runtime and viewer; see docs/manual-testing.md.
 */
import type { LiveDialog, LiveState, TakeoverViewport } from '../shared/protocol'
import { MAX_HTTP_AUTH_PASSWORD, MAX_HTTP_AUTH_REALM, MAX_HTTP_AUTH_USERNAME } from '../shared/http-auth'
import { MAX_VIEWPORT_DIMENSION } from '../shared/browser-tools'

export const LIVE_FRAME_MAGIC = 0xb7
export const LIVE_FRAME_VERSION = 2
export const LIVE_FRAME_HEADER_BYTES = 176
export const isRuntimeTabId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
/** Largest binary media frame (header + JPEG) the relay forwards. */
export const MAX_LIVE_FRAME_BYTES = 1_500_000
/** Largest text frame on either live socket. */
export const MAX_LIVE_TEXT_BYTES = 2048

export type LiveFrameHeader = {
  runtimeTabId: string
  navSeq: number
  frameSeq: number
  /** Frame swap time, milliseconds since the epoch (from CDP metadata). */
  timestamp: number
  /** Viewport size in CSS pixels. */
  deviceWidth: number
  deviceHeight: number
  pageScaleFactor: number
  offsetTop: number
  scrollOffsetX: number
  scrollOffsetY: number
}

const finite = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max

/** Validate a binary media frame. Returns the header, or null when the frame must be dropped. */
export function parseLiveFrameHeader(bytes: Uint8Array): LiveFrameHeader | null {
  if (bytes.byteLength < LIVE_FRAME_HEADER_BYTES + 4 || bytes.byteLength > MAX_LIVE_FRAME_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint8(0) !== LIVE_FRAME_MAGIC || view.getUint8(1) !== LIVE_FRAME_VERSION || view.getUint16(2, true) !== LIVE_FRAME_HEADER_BYTES) return null
  // JPEG start-of-image marker: a format check on the first two payload bytes, not decoding.
  if (bytes[LIVE_FRAME_HEADER_BYTES] !== 0xff || bytes[LIVE_FRAME_HEADER_BYTES + 1] !== 0xd8) return null
  const idLength = view.getUint16(4, true)
  if (idLength < 1 || idLength > 128 || view.getUint16(6, true) !== 0) return null
  const runtimeTabId = new TextDecoder().decode(bytes.subarray(48, 48 + idLength))
  if (!isRuntimeTabId(runtimeTabId) || bytes.subarray(48 + idLength, 176).some(b => b !== 0)) return null
  const header: LiveFrameHeader = {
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
  }
  if (!finite(header.timestamp, 0, 1e14) || !finite(header.deviceWidth, 1, 100_000) || !finite(header.deviceHeight, 1, 100_000)
    || !finite(header.pageScaleFactor, 0, 100) || !finite(header.offsetTop, -100_000, 100_000)
    || !finite(header.scrollOffsetX, -1e9, 1e9) || !finite(header.scrollOffsetY, -1e9, 1e9)) return null
  return header
}

/** Agent cursor/action events. Coordinates are viewport CSS pixels. Never text or key values. */
export type LiveCursorEvent = { runtimeTabId: string; navSeq: number; at: number } & (
  | { type: 'pointer'; x: number; y: number }
  | { type: 'click'; x: number; y: number; button: 'left' | 'middle' | 'right' }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'typing' }
  | { type: 'action'; tool: string; phase: 'start' | 'end'; ok?: boolean }
  | { type: 'navigation' }
)

const uint32 = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
const coordinate = (value: unknown): value is number => typeof value === 'number' && finite(value, -100_000, 100_000)
const delta = (value: unknown): value is number => typeof value === 'number' && finite(value, -1_000_000, 1_000_000)
const TOOL = /^[a-z][a-z0-9_]{0,63}$/

/**
 * Strictly validate and rebuild an event from the runtime. Only whitelisted
 * fields survive, so nothing else (text, URLs, page data) can reach viewers.
 */
export function sanitizeLiveEvent(value: unknown): LiveCursorEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const e = value as Record<string, unknown>
  if (!isRuntimeTabId(e.runtimeTabId) || !uint32(e.navSeq) || typeof e.at !== 'number' || !finite(e.at, 0, 1e14)) return null
  const base = { runtimeTabId: e.runtimeTabId, navSeq: e.navSeq, at: e.at }
  switch (e.type) {
    case 'pointer':
      return coordinate(e.x) && coordinate(e.y) ? { ...base, type: 'pointer', x: e.x, y: e.y } : null
    case 'click':
      return coordinate(e.x) && coordinate(e.y) && (e.button === 'left' || e.button === 'middle' || e.button === 'right')
        ? { ...base, type: 'click', x: e.x, y: e.y, button: e.button } : null
    case 'scroll':
      return coordinate(e.x) && coordinate(e.y) && delta(e.deltaX) && delta(e.deltaY)
        ? { ...base, type: 'scroll', x: e.x, y: e.y, deltaX: e.deltaX, deltaY: e.deltaY } : null
    case 'typing':
      return { ...base, type: 'typing' }
    case 'action':
      if (typeof e.tool !== 'string' || !TOOL.test(e.tool) || (e.phase !== 'start' && e.phase !== 'end') || (e.ok !== undefined && typeof e.ok !== 'boolean')) return null
      return { ...base, type: 'action', tool: e.tool, phase: e.phase, ...(typeof e.ok === 'boolean' ? { ok: e.ok } : {}) }
    case 'navigation':
      return { ...base, type: 'navigation' }
    default:
      return null
  }
}

export const LIVE_STATES: readonly LiveState[] = ['disabled', 'idle', 'starting', 'streaming', 'not_visible', 'blocked', 'stopped']
export const isLiveState = (value: unknown): value is LiveState => typeof value === 'string' && (LIVE_STATES as readonly string[]).includes(value)
/** Runtime-provided details are short machine codes; free text never reaches viewers. */
export const isDetailCode = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z_]{0,39}$/.test(value)

// ------------------------------------------------------------------ takeover

/** Modifier bitmask, in Chrome DevTools protocol order: Alt=1, Control=2, Meta=4, Shift=8. */
export const LIVE_MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const
export type LiveMouseButton = 'left' | 'middle' | 'right'
/**
 * One user input event for the tab the user controls. Coordinates are viewport CSS
 * pixels, as for cursor events. `mac` says whether the viewer's own platform uses
 * Command as its primary shortcut modifier; the runtime maps Command and Control when
 * the browser host differs, so Command+C on a Mac viewer copies on a Linux host.
 */
export type LiveInputEvent =
  | { kind: 'mouse'; type: 'move' | 'down' | 'up'; x: number; y: number; button: LiveMouseButton; clickCount: number; modifiers: number; mac: boolean }
  | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers: number; mac: boolean }
  | { kind: 'key'; type: 'down' | 'up'; key: string; code: string; modifiers: number; repeat: boolean; mac: boolean }
  /** Pasted text, an IME composition or a character without a key definition. */
  | { kind: 'text'; text: string }
  /** Release every key and button this viewer may still hold (focus left the view). */
  | { kind: 'release' }
  /**
   * Answer the dialog the controlled tab shows: a JavaScript dialog (`text` for a prompt), a
   * passkey prompt (`accept: false` cancels it), or an HTTP sign-in (!799): `username` and
   * `password` with `accept: true` sign in, and are relayed, never kept or logged.
   */
  | { kind: 'dialog'; accept: boolean; text?: string; username?: string; password?: string }
  /** The browser's own back, forward and reload for the controlled tab (live-navigate.v1). */
  | { kind: 'navigate'; action: LiveNavigation }
  /** Show the controlled tab in its browser window, with a passkey prompt it has (live-navigate.v1). */
  | { kind: 'show' }

export type LiveNavigation = 'reload' | 'back' | 'forward'
const NAVIGATIONS = new Set<unknown>(['reload', 'back', 'forward'])

/** Largest pasted/composed text in one input event, in UTF-16 code units. Viewers split longer text. */
export const MAX_LIVE_INPUT_TEXT = 200
/** A release (of one key, one mouse button or everything held): rate limits and queue bounds never drop these first. */
export const isLiveRelease = (event: LiveInputEvent): boolean => event.kind === 'release' || ((event.kind === 'mouse' || event.kind === 'key') && event.type === 'up')
/** Longest prompt answer; JSON escaping must keep a viewer message within MAX_LIVE_TEXT_BYTES. */
export const MAX_LIVE_DIALOG_TEXT = 500
/** Most tabs in one takeover: the tab handed over and the pages it opened. */
export const MAX_CONTROL_TABS = 8
const modifierMask = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 15
const NAMED_KEY = /^[A-Za-z][A-Za-z0-9]{1,31}$/
const KEY_CODE = /^[A-Za-z0-9]{0,32}$/
// C0/C1 controls (except tab, newline and carriage return in text), and unpaired surrogates are refused.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const cleanText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value) && !LONE_SURROGATE.test(value)
// A username or password: no control characters at all (HTTP sends them in a header), no unpaired surrogates.
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const credential = (value: unknown, max: number, allowEmpty: boolean): value is string => typeof value === 'string' && (allowEmpty || value.length > 0) && value.length <= max && !ANY_CONTROL.test(value) && !LONE_SURROGATE.test(value)
/** A KeyboardEvent.key value: a named key (Enter, ArrowLeft, Shift, F5 …) or the printable character(s) it produces. */
const keyValue = (value: unknown): value is string => typeof value === 'string' && (NAMED_KEY.test(value) || (value.length <= 4 && cleanText(value, 4) && !/[\t\n\r]/.test(value)))
const button = (value: unknown): value is LiveMouseButton => value === 'left' || value === 'middle' || value === 'right'

/**
 * Strictly validate and rebuild a viewer's takeover input. Only whitelisted fields
 * survive; anything malformed is dropped by the relay rather than forwarded.
 */
export function sanitizeLiveInput(value: unknown): LiveInputEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const e = value as Record<string, unknown>
  const mac = e.mac === true
  switch (e.kind) {
    case 'mouse':
      if ((e.type !== 'move' && e.type !== 'down' && e.type !== 'up') || !coordinate(e.x) || !coordinate(e.y) || !button(e.button) || !modifierMask(e.modifiers)
        || typeof e.clickCount !== 'number' || !Number.isInteger(e.clickCount) || e.clickCount < 0 || e.clickCount > 3) return null
      return { kind: 'mouse', type: e.type, x: e.x, y: e.y, button: e.button, clickCount: e.type === 'move' ? 0 : Math.max(1, e.clickCount), modifiers: e.modifiers, mac }
    case 'wheel':
      if (!coordinate(e.x) || !coordinate(e.y) || !coordinate(e.deltaX) || !coordinate(e.deltaY) || !modifierMask(e.modifiers)) return null
      return { kind: 'wheel', x: e.x, y: e.y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: e.modifiers, mac }
    case 'key':
      if ((e.type !== 'down' && e.type !== 'up') || !keyValue(e.key) || typeof e.code !== 'string' || !KEY_CODE.test(e.code) || !modifierMask(e.modifiers)) return null
      return { kind: 'key', type: e.type, key: e.key, code: e.code, modifiers: e.modifiers, repeat: e.repeat === true, mac }
    case 'text':
      return cleanText(e.text, MAX_LIVE_INPUT_TEXT) ? { kind: 'text', text: e.text } : null
    case 'release':
      return { kind: 'release' }
    case 'dialog':
      if (typeof e.accept !== 'boolean') return null
      // An HTTP sign-in's username and password: both, only to accept, never with a prompt's text.
      if (e.username !== undefined || e.password !== undefined) {
        if (!e.accept || e.text !== undefined || !credential(e.username, MAX_HTTP_AUTH_USERNAME, false) || !credential(e.password, MAX_HTTP_AUTH_PASSWORD, true)) return null
        return { kind: 'dialog', accept: true, username: e.username, password: e.password }
      }
      if (e.text === undefined) return { kind: 'dialog', accept: e.accept }
      return typeof e.text === 'string' && e.text.length <= MAX_LIVE_DIALOG_TEXT && !CONTROL.test(e.text) && !LONE_SURROGATE.test(e.text) ? { kind: 'dialog', accept: e.accept, text: e.text } : null
    case 'navigate':
      return NAVIGATIONS.has(e.action) ? { kind: 'navigate', action: e.action as LiveNavigation } : null
    case 'show':
      return { kind: 'show' }
    default:
      return null
  }
}

const DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload', 'passkey', 'http_auth'])
/** Longest dialog message shown to a viewer; longer page text is truncated. */
export const MAX_LIVE_DIALOG_MESSAGE = 500
// Truncate first, then drop controls and any surrogate half the cut (or the page) left behind.
const plain = (value: string, max: number) => value.slice(0, max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').replace(new RegExp(LONE_SURROGATE.source, 'g'), '')
/**
 * A JavaScript dialog of the controlled tab, rebuilt for viewers. Its message is page
 * text, shown only to the user who controls that tab so they can answer it. A passkey
 * prompt carries no page text: only whether the page asked for a passkey or to create
 * one, and the tab's origin. An HTTP sign-in (!799) carries the server's origin, its
 * realm (the server's own text, bounded), the scheme, whether an iframe asks and the
 * attempt; it needs an origin.
 */
export function sanitizeLiveDialog(value: unknown): LiveDialog | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const d = value as Record<string, unknown>
  if (typeof d.type !== 'string' || !DIALOG_TYPES.has(d.type)) return null
  if (d.type === 'passkey') {
    const origin = passkeyOrigin(d.origin)
    return { type: 'passkey', message: '', request: d.request === 'create' ? 'create' : 'get', ...(origin ? { origin } : {}) }
  }
  if (d.type === 'http_auth') {
    const origin = passkeyOrigin(d.origin)
    if (!origin) return null
    const attempt = typeof d.attempt === 'number' && Number.isInteger(d.attempt) && d.attempt >= 1 ? Math.min(d.attempt, 99) : 1
    return {
      type: 'http_auth', message: '', origin, realm: typeof d.realm === 'string' ? plain(d.realm, MAX_HTTP_AUTH_REALM) : '',
      scheme: d.scheme === 'digest' ? 'digest' : 'basic', frame: d.frame === 'iframe' ? 'iframe' : 'main', attempt,
    }
  }
  if (typeof d.message !== 'string') return null
  return {
    type: d.type as LiveDialog['type'],
    message: plain(d.message, MAX_LIVE_DIALOG_MESSAGE),
    ...(d.type === 'prompt' && typeof d.defaultValue === 'string' ? { defaultValue: plain(d.defaultValue, MAX_LIVE_DIALOG_TEXT) } : {}),
  }
}
/** An http(s) origin, exactly as URL serializes it; anything else is dropped. */
function passkeyOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255) return undefined
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : undefined
  } catch { return undefined }
}

/** The agent's note for the user when it hands over control: plain text, bounded. */
export const MAX_TAKEOVER_REASON = 300
export function takeoverReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = plain(value, MAX_TAKEOVER_REASON).replace(/\s+/g, ' ').trim()
  return text || undefined
}

/**
 * A viewer's Fit size (live-fit.v1): integers from 1 to browser_set_viewport's maximum, in CSS
 * pixels, as the agent's own viewport is bounded. `null` turns Fit off; undefined means invalid.
 */
export function sanitizeTakeoverViewport(value: unknown): TakeoverViewport | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { width, height } = value as Record<string, unknown>
  const dimension = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_VIEWPORT_DIMENSION
  return dimension(width) && dimension(height) ? { width, height } : undefined
}

/** Why the user's control of a tab ended. */
export type ControlEndReason =
  | 'user_released' | 'reclaim_accepted' | 'reclaim_timeout' | 'agent_reclaimed'
  | 'tab_closed' | 'live_view_stopped' | 'runtime_changed' | 'revoked' | 'unavailable'
/** Takeover state as one viewer sees it. */
export type ViewerControl = {
  /** This viewer can take control now (holder agent) or send input now (holder user). */
  available: boolean
  holder: 'agent' | 'user'
  /** The tab the user controls now: it streams and receives input (holder user). */
  runtimeTabId?: string
  /** Every tab of the takeover: the tab handed over and pages it opened (holder user). */
  tabs?: string[]
  /** Who started the takeover: the user, or the agent handing the tab over. */
  by?: 'user' | 'agent'
  /** An agent action begun before the takeover still runs in the tab; the user can act once it finishes. */
  busy?: boolean
  /** The agent asked for control back; it returns after this long without user input unless the user keeps it. */
  reclaim?: { reason?: string; idleMs: number }
  dialog?: LiveDialog
  /** The runtime offers the browser's back, forward and reload to the user in control (live-navigate.v1). */
  navigate?: boolean
  /** The runtime lays the tab out at a viewer's size while the user controls it, when the viewer asks (Fit, live-fit.v1). */
  fit?: boolean
  /** Why the most recent takeover ended (holder agent). */
  ended?: ControlEndReason
}

/**
 * What a viewer is told about the stream. Relay-derived states come first:
 * - offline: the runtime is not connected (paused, disconnected or closed)
 * - unsupported: the connected runtime cannot stream (older build)
 * - waiting_opt_in: live view is off in the runtime
 * - other_tab: this viewer's ticket is bound to a tab the agent is not operating now
 */
export type ViewerState = 'offline' | 'unsupported' | 'waiting_opt_in' | 'other_tab' | LiveState
export type ViewerStatus = {
  type: 'status'
  state: ViewerState
  optedIn: boolean
  capable: boolean
  connected: boolean
  streaming: boolean
  viewers: number
  runtimeTabId?: string
  detail?: string
  /** Takeover; absent when the runtime cannot hand control to viewers. */
  control?: ViewerControl
}
