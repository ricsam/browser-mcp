/**
 * Takeover input capture for the live viewer (Threadline !658). While the user
 * controls the streamed tab, pointer, wheel and keyboard input on the stage is
 * mapped to the tab's viewport CSS pixels and handed to `send` as
 * `LiveInputEvent`s, which the viewer relays. Nothing is recorded or logged.
 *
 * - The frame canvas is letterboxed (`object-fit: contain`): points are mapped
 *   through the drawn image's box, then the frame's device size.
 * - Keyboard input goes to a hidden textarea in the stage, so IME composition,
 *   dead keys, mobile keyboards and paste work; named keys and shortcuts are sent
 *   as key events, text that only arrives as input is sent as text.
 * - Touch (!798): a finger first moves the page's pointer to it, so what the page
 *   shows on hover is there. A tap clicks, a swipe scrolls, and a finger held still
 *   presses the left mouse button until it lifts, so its moves drag (sliders,
 *   puzzle pieces, lists, press-and-hold buttons). In pointer mode one finger moves
 *   the pointer without pressing it. The runtime replays the press, moves and
 *   release with Playwright's mouse, as a mouse drag's.
 * - Two fingers zoom and pan the picture, here only (!802): up to MAX_ZOOM times
 *   the whole tab, by a transform of the picture's canvases. Points map through the
 *   transformed picture, so taps, drags and pointer mode land under the finger at
 *   any zoom. While a finger holds the mouse button, other fingers are ignored.
 * - Pointer moves and wheel deltas go at most once per animation frame, so a drag
 *   reaches the page as a steady path.
 * - Shift+Escape moves keyboard focus out of the view (no keyboard trap).
 */
import { icon } from "./icons";
import { MAX_INPUT_TEXT, MAX_PASTE_TEXT, MODIFIERS, type FrameHeader, type LiveInputEvent, type MouseButton } from "./wire";

const BUTTONS: Record<number, MouseButton> = { 0: "left", 1: "middle", 2: "right" };
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 6;
const TOUCH_SLOP_PX = 8;
/** A finger held still this long presses the left mouse button where it is (in pointer mode it only points). */
const HOLD_MS = 450;
/** The most a pinch zooms the picture, in times the whole tab; below ZOOM_SNAP it is the whole tab again. */
const MAX_ZOOM = 4;
const ZOOM_SNAP = 1.02;
/** A first finger moves the page's pointer this long after it lands, so the fingers of a pinch move nothing in the page. */
const PINCH_GRACE_MS = 50;

type Point = { x: number; y: number };
/** The picture's zoom: its scale (1 is the whole tab) and offset, in the stage's CSS pixels. */
type Zoom = { s: number; tx: number; ty: number };
/** What the finger that touched the stage first does, and a second one with it. */
type Gesture =
  /** Down and still so far: a tap, a hold, or the start of a scroll or of pointing. */
  | { kind: "pending"; id: number; startX: number; startY: number; lastX: number; lastY: number }
  /** One finger scrolls the page, with wheel input where it started. */
  | { kind: "scroll"; id: number; startX: number; startY: number; lastX: number; lastY: number }
  /** Pointer mode: the finger moves the page's pointer, no button down. */
  | { kind: "point"; id: number }
  /** Touch and hold: the page's left mouse button is down until this finger lifts. */
  | { kind: "press"; id: number; point: Point }
  /** A finger beside the picture: nothing alone, a zoom with a second finger. */
  | { kind: "idle"; id: number }
  /** Two fingers zoom the picture; `mid` is where they started, in the stage, and `start` the zoom then. */
  | { kind: "pinch"; a: number; b: number; distance: number; mid: Point; start: Zoom }
  /** Nothing more happens until every finger is up (a zoom ended, a third finger came). */
  | { kind: "done" };
/**
 * Drawn over the picture, at a point in the tab: the mouse button a held finger keeps
 * down (a ring), or where pointer mode left the page's pointer (an arrow, since the
 * picture does not show the pointer).
 */
type Cue = { kind: "press" | "pointer" } & Point;
/** Touch changed what the viewer shows: a touch screen turned up, a held finger pressed or let go of the mouse button, or the picture's zoom changed. */
export type TouchChange = "touched" | "pressed" | "released" | "zoomed";

/** The viewer's own platform uses Command as its primary shortcut modifier. */
export const viewerMac = (() => {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform || navigator.platform || navigator.userAgent);
})();

const modifiersOf = (event: MouseEvent | KeyboardEvent) =>
  (event.altKey ? MODIFIERS.Alt : 0) | (event.ctrlKey ? MODIFIERS.Control : 0) | (event.metaKey ? MODIFIERS.Meta : 0) | (event.shiftKey ? MODIFIERS.Shift : 0);
const codeOf = (event: KeyboardEvent) => (/^[A-Za-z0-9]{0,32}$/.test(event.code) ? event.code : "");
const round = (value: number) => Math.round(value * 100) / 100;
/** Split text into relay-sized pieces, at most MAX_PASTE_TEXT in all, without cutting a surrogate pair. */
export function textChunks(text: string): string[] {
  const chunks: string[] = [];
  let current = "", total = 0;
  for (const char of text) {
    if (total + char.length > MAX_PASTE_TEXT) break;
    total += char.length;
    if (current.length + char.length > MAX_INPUT_TEXT) { chunks.push(current); current = ""; }
    current += char;
  }
  if (current) chunks.push(current);
  return chunks;
}
// Text the relay accepts: no control characters other than tab and newlines, and no unpaired surrogates.
// oxlint-disable-next-line no-control-regex -- removing control characters is the point
const cleanText = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");

export type InputCaptureOptions = {
  stage: HTMLElement;
  canvas: HTMLCanvasElement;
  /** Header of the frame currently drawn on the canvas. */
  frame(): FrameHeader | undefined;
  send(event: LiveInputEvent): void;
  /** Touch changed what the viewer shows (see `TouchChange`). */
  onTouch?(change: TouchChange): void;
};

export class InputCapture {
  readonly keys: HTMLTextAreaElement;
  /** The touch cue (see `Cue`); the viewer puts it in the stage, over the picture and under its panels. */
  readonly cue: HTMLElement;
  private readonly options: InputCaptureOptions;
  private enabled = false;
  private pressed = new Map<number, MouseButton>();
  /** Keys whose keydown was sent, by physical code (or key), with the key value sent. */
  private keysDown = new Map<string, string>();
  private clicks = { button: "", x: 0, y: 0, at: 0, count: 0 };
  private lastPoint?: { x: number; y: number };
  private move?: { x: number; y: number; modifiers: number };
  private wheel?: { x: number; y: number; deltaX: number; deltaY: number; modifiers: number };
  /** Fingers down on the stage, by pointer id, where they are (client pixels). */
  private fingers = new Map<number, Point>();
  private gesture?: Gesture;
  private holdTimer?: ReturnType<typeof setTimeout>;
  private hoverFrame = 0;
  private touchSeen: boolean;
  private pointing = false;
  private zoom: Zoom = { s: 1, tx: 0, ty: 0 };
  /** The cue drawn now, and the one to draw with the next frame's move. */
  private shown?: Cue;
  private queuedCue?: Cue;
  private readonly resize?: ResizeObserver;
  private composing = false;
  private raf = 0;
  private readonly listeners: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [];

  constructor(options: InputCaptureOptions) {
    this.options = options;
    this.touchSeen = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    this.cue = document.createElement("div");
    this.cue.className = "lv-touch-cue";
    this.cue.setAttribute("aria-hidden", "true");
    this.cue.hidden = true;
    this.cue.append(icon("cursor", 24));
    this.keys = document.createElement("textarea");
    this.keys.className = "lv-keys";
    this.keys.setAttribute("aria-label", "Keyboard input for the tab you control. Shift+Escape leaves the live view.");
    this.keys.setAttribute("autocomplete", "off");
    this.keys.setAttribute("autocapitalize", "off");
    this.keys.setAttribute("autocorrect", "off");
    this.keys.spellcheck = false;
    this.keys.tabIndex = -1;
    options.stage.append(this.keys);
    const on = <K extends keyof HTMLElementEventMap>(target: EventTarget, type: K, handler: (event: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      target.addEventListener(type, handler as EventListener, opts);
      this.listeners.push([target, type, handler as EventListener, opts]);
    };
    const { stage } = options;
    on(stage, "pointerdown", (event) => this.pointerDown(event));
    on(stage, "pointermove", (event) => this.pointerMove(event));
    on(stage, "pointerup", (event) => this.pointerUp(event));
    on(stage, "pointercancel", (event) => this.pointerCancel(event));
    on(stage, "wheel", (event) => this.onWheel(event), { passive: false });
    on(stage, "contextmenu", (event) => { if (this.enabled && this.onFrame(event)) event.preventDefault(); });
    on(this.keys, "keydown", (event) => this.keyDown(event));
    on(this.keys, "keyup", (event) => this.keyUp(event));
    on(this.keys, "compositionstart", () => { this.composing = true; });
    on(this.keys, "compositionend", (event) => { this.composing = false; this.sendText(event.data); this.keys.value = ""; });
    on(this.keys, "input", (event) => this.onInput(event as InputEvent));
    on(this.keys, "paste", (event) => this.onPaste(event));
    on(this.keys, "blur", () => this.releaseKeys());
    // A finger anywhere in the viewer (Take control, say) makes this a touch screen, also beside a mouse.
    on(stage.ownerDocument, "pointerdown", (event) => { if (event.pointerType === "touch") this.noteTouch(); }, { capture: true });
    if (typeof ResizeObserver === "function") {
      this.resize = new ResizeObserver(() => this.relayout());
      this.resize.observe(stage);
    }
  }

  /** Capture input only while the user controls the tab this view shows. */
  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    const pressing = this.pressing;
    // Lift whatever is still held before input stops (a page dialog opened, the stream moved).
    if (!enabled && (this.pressed.size || this.keysDown.size || pressing)) this.options.send({ kind: "release" });
    this.enabled = enabled;
    this.keys.tabIndex = enabled ? 0 : -1;
    if (!enabled) {
      this.pressed.clear();
      this.keysDown.clear();
      this.move = this.wheel = this.queuedCue = undefined;
      clearTimeout(this.holdTimer);
      cancelAnimationFrame(this.hoverFrame);
      this.gesture = undefined;
      this.fingers.clear();
      this.showCue(undefined);
      this.composing = false;
      if (document.activeElement === this.keys) this.keys.blur();
      if (pressing) this.options.onTouch?.("released");
    }
  }

  focus() { if (this.enabled) this.keys.focus({ preventScroll: true }); }

  /** A touch screen: the primary pointer is coarse (a phone or tablet), or a finger touched this page. */
  get touchScreen() { return this.touchSeen; }
  /** Pointer mode: one finger moves the page's pointer without pressing it, instead of scrolling. */
  get pointerMode() { return this.pointing; }
  /** A held finger keeps the page's left mouse button down. */
  get pressing() { return this.gesture?.kind === "press"; }
  /** How far two fingers zoomed the picture: 1 is the whole tab. */
  get zoomLevel() { return this.zoom.s; }

  /** Show the whole tab again (a reset control, the end of a takeover, another tab). */
  resetZoom() { this.setZoom({ s: 1, tx: 0, ty: 0 }); }

  setPointerMode(on: boolean) {
    if (on === this.pointing) return;
    this.pointing = on;
    if (on) return;
    // Off: no pointer is drawn any more, and a finger that was pointing stops.
    if (this.queuedCue?.kind === "pointer") this.queuedCue = undefined;
    if (this.shown?.kind === "pointer") this.showCue(undefined);
    if (this.gesture?.kind === "point") this.gesture = this.fingers.size ? { kind: "done" } : undefined;
  }

  /** The picture or the stage changed: keep the zoom within the picture, and the cue on its point in the tab. */
  relayout() {
    if (this.zoom.s > 1) this.setZoom(this.zoom);
    else if (this.shown) this.placeCue();
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.holdTimer);
    cancelAnimationFrame(this.hoverFrame);
    this.resize?.disconnect();
    for (const [target, type, handler, opts] of this.listeners) target.removeEventListener(type, handler, opts);
    this.keys.remove();
    this.cue.remove();
  }

  // ---------------------------------------------------------------- mapping

  /** Events on the picture itself; banners and panels in the stage keep their own clicks. */
  private onFrame(event: Event) { return event.target === this.options.canvas || event.target === this.options.stage; }

  /** Viewport CSS pixels of the controlled tab, or undefined outside the picture (clamped while dragging). */
  private toPage(clientX: number, clientY: number, clamp = false): { x: number; y: number } | undefined {
    const frame = this.options.frame();
    const canvas = this.options.canvas;
    if (!frame || !canvas.width || !canvas.height) return undefined;
    const rect = canvas.getBoundingClientRect();
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    if (!(scale > 0)) return undefined;
    const left = rect.left + (rect.width - canvas.width * scale) / 2;
    const top = rect.top + (rect.height - canvas.height * scale) / 2;
    let ix = (clientX - left) / scale, iy = (clientY - top) / scale;
    if (ix < 0 || iy < 0 || ix > canvas.width || iy > canvas.height) {
      if (!clamp) return undefined;
      ix = Math.min(canvas.width, Math.max(0, ix));
      iy = Math.min(canvas.height, Math.max(0, iy));
    }
    return { x: round((ix * frame.deviceWidth) / canvas.width), y: round((iy * frame.deviceHeight) / canvas.height - frame.offsetTop) };
  }

  /** Where a point of the controlled tab is drawn, in CSS pixels from the stage's padding box; undefined without a picture. */
  private toStage(point: Point): Point | undefined {
    const frame = this.options.frame();
    const { canvas, stage } = this.options;
    if (!frame || !canvas.width || !canvas.height) return undefined;
    const rect = canvas.getBoundingClientRect(), box = stage.getBoundingClientRect();
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
    if (!(scale > 0)) return undefined;
    const left = rect.left + (rect.width - canvas.width * scale) / 2;
    const top = rect.top + (rect.height - canvas.height * scale) / 2;
    return {
      x: left + ((point.x * canvas.width) / frame.deviceWidth) * scale - box.left - stage.clientLeft,
      y: top + (((point.y + frame.offsetTop) * canvas.height) / frame.deviceHeight) * scale - box.top - stage.clientTop,
    };
  }

  private clickCount(button: MouseButton, clientX: number, clientY: number) {
    const now = performance.now();
    const again = this.clicks.button === button && now - this.clicks.at < MULTI_CLICK_MS && Math.hypot(clientX - this.clicks.x, clientY - this.clicks.y) < MULTI_CLICK_PX;
    this.clicks = { button, x: clientX, y: clientY, at: now, count: again ? Math.min(3, this.clicks.count + 1) : 1 };
    return this.clicks.count;
  }

  // ---------------------------------------------------------------- pointer

  private pointerDown(event: PointerEvent) {
    if (!this.enabled || !this.onFrame(event)) return;
    const point = this.toPage(event.clientX, event.clientY);
    const touch = event.pointerType === "touch";
    // Beside the picture (the stage around it) a finger can still zoom it with another; a mouse does nothing.
    if (!point && !touch) return;
    event.preventDefault();
    if (point) this.focus();
    try { this.options.stage.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    if (touch) { this.touchStart(event, point); return; }
    if (!point) return;
    const button = BUTTONS[event.button];
    if (!button) return;
    this.flush();
    this.pressed.set(event.pointerId * 8 + event.button, button);
    this.lastPoint = point;
    this.options.send({ kind: "mouse", type: "down", ...point, button, clickCount: this.clickCount(button, event.clientX, event.clientY), modifiers: modifiersOf(event), mac: viewerMac });
  }

  private pointerMove(event: PointerEvent) {
    if (!this.enabled) return;
    if (event.pointerType === "touch") { this.touchMove(event); return; }
    const dragging = this.pressed.size > 0;
    if (!dragging && !this.onFrame(event)) return;
    const point = this.toPage(event.clientX, event.clientY, dragging);
    if (!point) return;
    this.lastPoint = point;
    this.move = { ...point, modifiers: modifiersOf(event) };
    this.schedule();
  }

  private pointerUp(event: PointerEvent) {
    if (!this.enabled) return;
    try { this.options.stage.releasePointerCapture(event.pointerId); } catch { /* released */ }
    if (event.pointerType === "touch") { this.touchEnd(event, false); return; }
    const key = event.pointerId * 8 + event.button;
    const button = this.pressed.get(key);
    if (!button) return;
    this.pressed.delete(key);
    this.flush();
    const point = this.toPage(event.clientX, event.clientY, true) ?? this.lastPoint;
    if (!point) return;
    this.options.send({ kind: "mouse", type: "up", ...point, button, clickCount: Math.max(1, this.clicks.count), modifiers: modifiersOf(event), mac: viewerMac });
  }

  private pointerCancel(event: PointerEvent) {
    if (event.pointerType === "touch") this.touchEnd(event, true);
    // The browser took the pointer (for example a system gesture): lift what it held.
    if (this.pressed.size) { this.pressed.clear(); this.options.send({ kind: "release" }); }
  }

  // ---------------------------------------------------------------- touch

  private noteTouch() {
    if (this.touchSeen) return;
    this.touchSeen = true;
    this.options.onTouch?.("touched");
  }

  private touchStart(event: PointerEvent, point: Point | undefined) {
    // The first finger on the screen: whatever an earlier touch left behind (a lift this page never saw) is over.
    if (event.isPrimary) {
      if (this.gesture) this.finish(this.gesture, true);
      this.fingers.clear();
      this.gesture = undefined;
    }
    this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = this.gesture;
    if (gesture) {
      // Another finger. The finger that holds the mouse button keeps it, and other fingers are ignored
      // until it lifts. Otherwise two fingers zoom and pan the picture (a tap, a hold or a scroll ends),
      // and a third finger ends the zoom until every finger is up.
      if (gesture.kind === "pinch") this.gesture = { kind: "done" };
      else if (gesture.kind !== "press" && gesture.kind !== "done") {
        clearTimeout(this.holdTimer);
        this.startPinch(gesture.id, event.pointerId);
      }
      return;
    }
    // Beside the picture a finger does nothing on its own.
    if (!point) { this.gesture = { kind: "idle", id: event.pointerId }; return; }
    const pending: Gesture = { kind: "pending", id: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY };
    this.gesture = pending;
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => this.hold(), HOLD_MS);
    // The page's pointer goes to the finger first, so what the page shows on hover is there before a
    // press or a tap's click; a moment later, so that a second finger making it a pinch moves nothing.
    // Animation frames, not a timer: Chrome holds timers back for a while after a touch starts.
    cancelAnimationFrame(this.hoverFrame);
    const hoverAt = performance.now() + PINCH_GRACE_MS;
    const hover = () => {
      if (this.gesture !== pending) return;
      if (performance.now() < hoverAt) this.hoverFrame = requestAnimationFrame(hover);
      else this.moveTo(point, this.pointing ? "pointer" : undefined);
    };
    this.hoverFrame = requestAnimationFrame(hover);
  }

  private touchMove(event: PointerEvent) {
    const finger = this.fingers.get(event.pointerId);
    if (finger) { finger.x = event.clientX; finger.y = event.clientY; }
    const gesture = this.gesture;
    if (!gesture || gesture.kind === "done" || gesture.kind === "idle") return;
    if (gesture.kind === "pinch") {
      if (event.pointerId === gesture.a || event.pointerId === gesture.b) this.pinch(gesture);
      return;
    }
    if (gesture.id !== event.pointerId) return;
    if (gesture.kind === "pending") {
      gesture.lastX = event.clientX;
      gesture.lastY = event.clientY;
      if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < TOUCH_SLOP_PX) return;
      clearTimeout(this.holdTimer);
      // A moving finger points in pointer mode, and otherwise scrolls the page, from where it started.
      this.gesture = this.pointing
        ? { kind: "point", id: gesture.id }
        : { kind: "scroll", id: gesture.id, startX: gesture.startX, startY: gesture.startY, lastX: gesture.startX, lastY: gesture.startY };
      this.touchMove(event);
      return;
    }
    if (gesture.kind === "scroll") {
      const anchor = this.toPage(gesture.startX, gesture.startY, true);
      const from = this.toPage(gesture.lastX, gesture.lastY, true), to = this.toPage(event.clientX, event.clientY, true);
      gesture.lastX = event.clientX;
      gesture.lastY = event.clientY;
      if (!anchor || !from || !to) return;
      // Dragging content up scrolls down, as on a touch screen.
      this.queueWheel(anchor, from.x - to.x, from.y - to.y, 0);
      return;
    }
    // A drag (the button is down) or pointing: the page's pointer follows the finger, clamped to the picture.
    const point = this.toPage(event.clientX, event.clientY, true);
    if (!point) return;
    if (gesture.kind === "press") gesture.point = point;
    this.moveTo(point, gesture.kind === "press" ? "press" : "pointer");
  }

  /** A finger lifted, or the device took its touch back (`cancelled`: a system gesture, a call). */
  private touchEnd(event: PointerEvent, cancelled: boolean) {
    this.fingers.delete(event.pointerId);
    const gesture = this.gesture;
    if (!gesture) return;
    // A zoom ends with either finger; then, as after a third finger, nothing happens until every finger is up.
    if (gesture.kind === "done" || gesture.kind === "pinch") {
      this.gesture = this.fingers.size ? { kind: "done" } : undefined;
      return;
    }
    // Another finger lifted beside a press: the button stays down.
    if (gesture.id !== event.pointerId) return;
    this.gesture = this.fingers.size ? { kind: "done" } : undefined;
    this.finish(gesture, cancelled, cancelled ? undefined : this.toPage(event.clientX, event.clientY, true));
  }

  /** The gesture's finger is up (`at`: where it lifted). */
  private finish(gesture: Gesture, cancelled: boolean, at?: Point) {
    clearTimeout(this.holdTimer);
    cancelAnimationFrame(this.hoverFrame);
    if (gesture.kind === "pending") {
      // A tap clicks where it started; a cancelled one clicks nothing.
      if (cancelled) return;
      const point = this.toPage(gesture.startX, gesture.startY);
      if (!point) return;
      this.flush();
      const clickCount = this.clickCount("left", gesture.startX, gesture.startY);
      const base = { kind: "mouse" as const, ...point, button: "left" as const, clickCount, modifiers: 0, mac: viewerMac };
      this.options.send({ ...base, type: "move" });
      this.options.send({ ...base, type: "down" });
      this.options.send({ ...base, type: "up" });
      if (this.pointing) this.showCue({ kind: "pointer", ...point });
    } else if (gesture.kind === "press") {
      // The button goes up where the finger lifted (where it last was, when the device took the touch back).
      this.flush();
      this.options.send({ kind: "mouse", type: "up", ...(at ?? gesture.point), button: "left", clickCount: 1, modifiers: 0, mac: viewerMac });
      this.showCue(undefined);
      this.options.onTouch?.("released");
    } else if (gesture.kind === "point") {
      // The pointer stays where the finger lifted, so what it opened on hover stays open.
      this.flush();
    }
  }

  /**
   * A finger held still for HOLD_MS. In pointer mode it only points, so lifting it clicks
   * nothing. Otherwise the left mouse button goes down where it is, and its moves until it
   * lifts are a drag, which the page takes as a mouse drag.
   */
  private hold() {
    const gesture = this.gesture;
    if (!this.enabled || gesture?.kind !== "pending") return;
    if (this.pointing) { this.gesture = { kind: "point", id: gesture.id }; return; }
    const point = this.toPage(gesture.lastX, gesture.lastY, true);
    if (!point) { this.gesture = { kind: "done" }; return; }
    this.gesture = { kind: "press", id: gesture.id, point };
    this.flush();
    // A press is no part of a double-click.
    this.clicks = { button: "", x: 0, y: 0, at: 0, count: 0 };
    const base = { kind: "mouse" as const, ...point, button: "left" as const, clickCount: 1, modifiers: 0, mac: viewerMac };
    this.options.send({ ...base, type: "move" });
    this.options.send({ ...base, type: "down" });
    this.showCue({ kind: "press", ...point });
    // A short buzz, where the device has one and lets this page use it (not iOS, nor most cross-origin frames).
    try { navigator.vibrate?.(15); } catch { /* not allowed here */ }
    this.options.onTouch?.("pressed");
  }

  /** The page's pointer goes to `point` with the next animation frame, as the mouse's moves do; `cue` is drawn there. */
  private moveTo(point: Point, cue?: Cue["kind"]) {
    this.move = { ...point, modifiers: 0 };
    if (cue) this.queuedCue = { kind: cue, ...point };
    this.schedule();
  }

  // ---------------------------------------------------------------- zoom

  /** The client position of the stage's padding box, which the picture's canvases fill. */
  private stageOrigin(): Point {
    const { stage } = this.options;
    const rect = stage.getBoundingClientRect();
    return { x: rect.left + stage.clientLeft, y: rect.top + stage.clientTop };
  }

  private startPinch(a: number, b: number) {
    const pa = this.fingers.get(a), pb = this.fingers.get(b);
    if (!pa || !pb) { this.gesture = { kind: "done" }; return; }
    const origin = this.stageOrigin();
    this.gesture = {
      kind: "pinch", a, b,
      distance: Math.max(1, Math.hypot(pa.x - pb.x, pa.y - pb.y)),
      mid: { x: (pa.x + pb.x) / 2 - origin.x, y: (pa.y + pb.y) / 2 - origin.y },
      start: { ...this.zoom },
    };
  }

  /** Two fingers zoom and pan the picture, which sends nothing: the point of it that was between them stays between them. */
  private pinch(gesture: Extract<Gesture, { kind: "pinch" }>) {
    const a = this.fingers.get(gesture.a), b = this.fingers.get(gesture.b);
    if (!a || !b) return;
    const { start, mid } = gesture;
    const origin = this.stageOrigin();
    const scale = Math.min(MAX_ZOOM, Math.max(1, start.s * (Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) / gesture.distance)));
    const x = (a.x + b.x) / 2 - origin.x, y = (a.y + b.y) / 2 - origin.y;
    this.setZoom({ s: scale, tx: x - (scale * (mid.x - start.tx)) / start.s, ty: y - (scale * (mid.y - start.ty)) / start.s });
  }

  /** Where the whole picture is drawn on the stage when it is not zoomed (`object-fit: contain`), and the stage's size. */
  private pictureBox() {
    const { canvas, stage } = this.options;
    const width = stage.clientWidth, height = stage.clientHeight;
    if (!canvas.width || !canvas.height || !width || !height) return undefined;
    const fit = Math.min(width / canvas.width, height / canvas.height);
    const w = canvas.width * fit, h = canvas.height * fit;
    return { width, height, x: (width - w) / 2, y: (height - h) / 2, w, h };
  }

  /**
   * Zoom the picture: between the whole tab and MAX_ZOOM times it, centered along an axis where
   * it is smaller than the stage and covering the stage where it is larger (as r5d's viewer).
   * The transform goes on the picture's canvases through the stage's custom properties.
   */
  private setZoom(next: Zoom) {
    const box = this.pictureBox();
    let zoom: Zoom = { s: 1, tx: 0, ty: 0 };
    if (box && next.s >= ZOOM_SNAP) {
      const s = Math.min(MAX_ZOOM, next.s);
      const axis = (offset: number, size: number, start: number, length: number) =>
        length * s <= size ? (size - length * s) / 2 - start * s : Math.min(-start * s, Math.max(size - (start + length) * s, offset));
      zoom = { s, tx: round(axis(next.tx, box.width, box.x, box.w)), ty: round(axis(next.ty, box.height, box.y, box.h)) };
    }
    const before = this.zoom;
    if (zoom.s !== before.s || zoom.tx !== before.tx || zoom.ty !== before.ty) {
      this.zoom = zoom;
      const { style, dataset } = this.options.stage;
      if (zoom.s > 1) {
        dataset.zoomed = "";
        style.setProperty("--lv-zoom", String(zoom.s));
        style.setProperty("--lv-zoom-x", `${zoom.tx}px`);
        style.setProperty("--lv-zoom-y", `${zoom.ty}px`);
      } else {
        delete dataset.zoomed;
        for (const name of ["--lv-zoom", "--lv-zoom-x", "--lv-zoom-y"]) style.removeProperty(name);
      }
    }
    // The cue stays on its point, at its own size.
    if (this.shown) this.placeCue();
    // The viewer shows the zoom to a tenth, and a reset control while there is one.
    if (Math.round(before.s * 10) !== Math.round(zoom.s * 10) || (before.s > 1) !== (zoom.s > 1)) this.options.onTouch?.("zoomed");
  }

  private showCue(cue: Cue | undefined) {
    this.shown = cue;
    this.placeCue();
  }

  /** Draw the cue where its point is in the picture now (the picture may have moved or changed size). */
  private placeCue() {
    const cue = this.shown;
    const at = cue && this.enabled ? this.toStage(cue) : undefined;
    this.cue.hidden = !at;
    if (!cue || !at) return;
    this.cue.dataset.kind = cue.kind;
    this.cue.style.transform = `translate(${round(at.x)}px, ${round(at.y)}px)`;
  }

  private onWheel(event: WheelEvent) {
    if (!this.enabled || !this.onFrame(event)) return;
    const point = this.toPage(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.options.frame()?.deviceHeight ?? 800 : 1;
    this.queueWheel(point, event.deltaX * unit, event.deltaY * unit, modifiersOf(event));
  }

  private queueWheel(point: { x: number; y: number }, deltaX: number, deltaY: number, modifiers: number) {
    const wheel = this.wheel;
    this.wheel = wheel && wheel.x === point.x && wheel.y === point.y
      ? { ...wheel, deltaX: wheel.deltaX + deltaX, deltaY: wheel.deltaY + deltaY, modifiers }
      : (this.flush(), { ...point, deltaX, deltaY, modifiers });
    this.schedule();
  }

  /** Pointer moves and wheel deltas coalesce to one event per animation frame. */
  private schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.flush(); });
  }
  private flush() {
    const move = this.move, wheel = this.wheel, cue = this.queuedCue;
    this.move = this.wheel = this.queuedCue = undefined;
    if (move) this.options.send({ kind: "mouse", type: "move", x: move.x, y: move.y, button: "left", clickCount: 0, modifiers: move.modifiers, mac: viewerMac });
    if (wheel && (wheel.deltaX || wheel.deltaY)) {
      const clamp = (value: number) => Math.max(-10_000, Math.min(10_000, round(value)));
      this.options.send({ kind: "wheel", x: wheel.x, y: wheel.y, deltaX: clamp(wheel.deltaX), deltaY: clamp(wheel.deltaY), modifiers: wheel.modifiers, mac: viewerMac });
    }
    if (cue) this.showCue(cue);
  }

  // ---------------------------------------------------------------- keyboard

  private keyDown(event: KeyboardEvent) {
    if (!this.enabled) return;
    if (event.key === "Escape" && event.shiftKey) { event.preventDefault(); this.keys.blur(); return; }
    // IME composition and dead keys produce text through composition/input events.
    if (event.isComposing || this.composing || event.key === "Process" || event.key === "Dead" || event.key === "Unidentified" || event.keyCode === 229) return;
    // Paste shortcut: let the local paste event deliver the viewer's clipboard text.
    if ((viewerMac ? event.metaKey : event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "v") return;
    if (!event.key || event.key.length > 32) return;
    event.preventDefault();
    const id = event.code || event.key;
    this.keysDown.set(id, event.key);
    this.options.send({ kind: "key", type: "down", key: event.key, code: codeOf(event), modifiers: modifiersOf(event), repeat: event.repeat, mac: viewerMac });
  }

  private keyUp(event: KeyboardEvent) {
    if (!this.enabled) return;
    const id = event.code || event.key;
    const key = this.keysDown.get(id);
    if (key === undefined) return;
    this.keysDown.delete(id);
    event.preventDefault();
    // macOS fires no keyup for keys released while Command is held: lift them with it.
    if (viewerMac && event.key === "Meta")
      for (const [other, value] of [...this.keysDown]) {
        this.keysDown.delete(other);
        this.options.send({ kind: "key", type: "up", key: value, code: /^[A-Za-z0-9]{0,32}$/.test(other) && other !== value ? other : "", modifiers: modifiersOf(event), repeat: false, mac: viewerMac });
      }
    this.options.send({ kind: "key", type: "up", key, code: codeOf(event), modifiers: modifiersOf(event), repeat: false, mac: viewerMac });
  }

  private onInput(event: InputEvent) {
    if (!this.enabled || this.composing || event.isComposing) return;
    // Composed text was sent at compositionend; WebKit repeats it in an input event that follows.
    if (event.inputType === "insertCompositionText" || event.inputType === "insertFromComposition") { this.keys.value = ""; return; }
    // Text that arrived without a key event we handled: dead keys, mobile keyboards, dictation.
    if (event.inputType.startsWith("insert") && event.data) this.sendText(event.data);
    else if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") this.sendText("\n");
    this.keys.value = "";
  }

  private onPaste(event: ClipboardEvent) {
    if (!this.enabled) return;
    event.preventDefault();
    this.sendText(event.clipboardData?.getData("text/plain") ?? "");
  }

  private sendText(text: string | null | undefined) {
    if (!this.enabled || !text) return;
    for (const chunk of textChunks(cleanText(text))) this.options.send({ kind: "text", text: chunk });
  }

  /** Focus left the view: lift every key it still holds in the page. */
  private releaseKeys() {
    if (!this.keysDown.size) return;
    this.keysDown.clear();
    if (this.enabled) this.options.send({ kind: "release" });
  }
}
