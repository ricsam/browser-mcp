import type { CDPSession, ElementHandle, Frame, Page } from "playwright-core";
import { showsRestoredDocument } from "./back-forward-cache";
import type { ElementSummary, Point } from "./browser-target";

/**
 * Pointer input through the frames that hold an element or a point.
 *
 * Covers in ancestor documents (!836). An element of an iframe is reached by a pointer only where
 * each ancestor document shows that iframe: an overlay of the page over the iframe takes a click at
 * the element's position, as it would take a person's. The probes in the element's own frame cannot
 * see it, so `framePath` looks in each ancestor document, read-only.
 *
 * Moved cross-site frames of restored documents (!825, !834). A cross-site iframe renders in a
 * process of its own, and Chrome's browser process maps input at a point of the page into it with
 * the frame's position as the page's renderer last reported it. When Chrome shows a document again
 * from its back/forward cache and the document moves such a frame while it comes back (a pageshow
 * handler that adds a line above it, for example), Chrome 157 keeps the position from before in
 * some restores, and keeps it until the frame moves again: a mouse event at the page position of a
 * button in that frame arrives in the frame as far off as the frame moved. (Measured: the frame
 * moved down 34 px; in a third to two thirds of the restores every mouse event landed 34 px below
 * its point, in the front tab and behind another.) Chrome takes input on the frame's own target, at
 * the frame's own coordinates, without that mapping. So in a restored document, input aimed at an
 * element of such a frame (`FrameTarget.forElement`) and input at a point of the page that falls in
 * one (`FrameTarget.at`) goes there; HTML drag and drop that it starts is intercepted, as
 * Playwright's mouse has Chrome do for the page, and carried on with drag events on the frame's
 * target (`DragInterception`). Every other frame, and every document that was not restored, keeps
 * the page's input, as before.
 */

export type Modifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";
export type Button = "left" | "middle" | "right";
/** Whether a pointer at an element's point reaches its frame through the frame's ancestors, and where that is in the local root and in the page. */
export type FramePath =
  | { kind: "reached"; root: Point; page: Point }
  | { kind: "outside_viewport" }
  | { kind: "covered"; cover: ElementSummary; layer?: ElementSummary; passThrough?: true };

const MODIFIER_BITS: Record<Exclude<Modifier, "ControlOrMeta">, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const BUTTON_BITS: Record<Button, number> = { left: 1, right: 2, middle: 4 };
/** How long a release after a move with a button held waits for Chrome to hand over an HTML drag that the move started. */
export const DRAG_HANDOVER_MS = 150;

/** CDP's modifier bit mask of modifier keys (ControlOrMeta as the browser's platform has it). */
export function modifierBits(modifiers: readonly Modifier[]): number {
  let bits = 0;
  for (const modifier of modifiers) bits |= MODIFIER_BITS[modifier === "ControlOrMeta" ? (process.platform === "darwin" ? "Meta" : "Control") : modifier];
  return bits;
}

/** CDP's `buttons` mask of the mouse buttons held. */
export function buttonBits(buttons: Iterable<Button>): number {
  let bits = 0;
  for (const button of buttons) bits |= BUTTON_BITS[button];
  return bits;
}

/**
 * Where an iframe's document starts in its parent's viewport, or transformed: a frame that an
 * element transforms or zooms has coordinates of its own, and keeps the page's input. Serialized
 * into the parent by Playwright: self-contained and read-only.
 */
function frameOrigin(iframe: Element): Point | "transformed" | "detached" {
  const view = iframe.ownerDocument?.defaultView;
  if (!iframe.isConnected || !view) return "detached";
  const zoom = (iframe as Element & { currentCSSZoom?: number }).currentCSSZoom;
  if (zoom !== undefined && zoom !== 1) return "transformed";
  for (let node: Element | null = iframe; node; node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null)) {
    const style = view.getComputedStyle(node);
    if (style.transform !== "none" || style.scale !== "none" || style.rotate !== "none" || style.translate !== "none") return "transformed";
  }
  const box = iframe.getBoundingClientRect();
  const style = view.getComputedStyle(iframe);
  return { x: box.left + iframe.clientLeft + Number.parseFloat(style.paddingLeft), y: box.top + iframe.clientTop + Number.parseFloat(style.paddingTop) };
}

/**
 * What a pointer at `point` of the iframe's parent reaches there: null for the iframe itself, or a
 * summary of what covers it (and of the dialog, banner or fixed layer it belongs to), as
 * probeInPage summarizes one, never a form value. An iframe that takes no pointer input
 * (pointer-events: none) is passed through. Read-only.
 */
function parentHit(
  iframe: Element,
  options: { point: Point; nameChars: number },
): { cover: ElementSummary; layer?: ElementSummary; passThrough?: true } | "outside" | null {
  const root = iframe.getRootNode() as Document | ShadowRoot;
  const view = iframe.ownerDocument.defaultView!;
  const { point } = options;
  if (point.x < 0 || point.y < 0 || point.x >= view.innerWidth || point.y >= view.innerHeight) return "outside";
  const hit = root.elementFromPoint(point.x, point.y);
  if (!hit) return "outside";
  if (hit === iframe) return null;
  const parentOf = (node: Element): Element | null => node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null);
  const summarize = (node: Element): ElementSummary => {
    const role = node.getAttribute("role") ?? undefined;
    const field = node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.tagName === "SELECT";
    const password = node.tagName === "INPUT" && (node as HTMLInputElement).type === "password";
    const raw =
      node.getAttribute("aria-label") ??
      node.getAttribute("title") ??
      (field ? [...((node as HTMLInputElement).labels ?? [])][0]?.textContent || (password ? "" : (node.getAttribute("placeholder") ?? "")) : (node.textContent ?? ""));
    const name = raw.replace(/\s+/g, " ").trim().slice(0, options.nameChars);
    return { tag: node.tagName.toLowerCase(), ...(role ? { role } : {}), ...(name ? { name } : {}) };
  };
  let layer: Element | undefined;
  const doc = iframe.ownerDocument;
  for (let node: Element | null = hit; node && node !== doc.body && node !== doc.documentElement; node = parentOf(node)) {
    const s = view.getComputedStyle(node);
    if (
      node.matches(
        'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [role="tooltip"], [role="alert"], [role="banner"], [role="region"], header, nav, aside, footer',
      ) ||
      s.position === "fixed" ||
      s.position === "sticky"
    ) {
      layer = node;
      break;
    }
  }
  return {
    cover: summarize(hit),
    ...(layer && layer !== hit ? { layer: summarize(layer) } : {}),
    ...(view.getComputedStyle(iframe).pointerEvents === "none" ? { passThrough: true as const } : {}),
  };
}

/** The iframe whose document a pointer at `point` of this document reaches, or null. Read-only. */
function iframeAt(point: Point): Element | null {
  let hit = document.elementFromPoint(point.x, point.y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit || (hit.tagName !== "IFRAME" && hit.tagName !== "FRAME")) return null;
  // Only its content box shows the frame's document: its border and padding are the iframe's own.
  const box = hit.getBoundingClientRect();
  const style = getComputedStyle(hit);
  const left = box.left + hit.clientLeft + Number.parseFloat(style.paddingLeft);
  const top = box.top + hit.clientTop + Number.parseFloat(style.paddingTop);
  const width = hit.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
  const height = hit.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
  return point.x >= left && point.y >= top && point.x < left + width && point.y < top + height ? hit : null;
}

/** The frames that hold an element below the page's main frame: its own first, then each ancestor. Empty for the main frame's elements. */
export async function frameChain(handle: ElementHandle): Promise<Frame[]> {
  const chain: Frame[] = [];
  const frame = await handle.ownerFrame().catch(() => null);
  for (let node: Frame | null = frame; node?.parentFrame(); node = node.parentFrame()) chain.push(node);
  return chain;
}

/**
 * Whether a pointer at `point` of `chain[0]` reaches that frame through each ancestor document:
 * each must show the iframe there, not cover it or have it outside its viewport. `root` is the
 * point in the viewport of `chain[inRoot - 1]`, `page` in the page's, through each iframe's
 * content box (Playwright's boxes of a cross-site frame's elements start at its border box, !837).
 * Undefined when an element transforms or zooms a frame, or a frame went away: the caller keeps
 * the page's input then. Read-only.
 */
export async function framePath(chain: readonly Frame[], point: Point, nameChars: number, inRoot = 1): Promise<FramePath | undefined> {
  let current = point;
  let root = point;
  for (let index = 0; index < chain.length; index++) {
    // The point in the local root's viewport: the element's frame and those between them added.
    if (index === inRoot - 1) root = current;
    const iframe = await chain[index]!.frameElement().catch(() => undefined);
    if (!iframe) return undefined;
    try {
      const origin = await iframe.evaluate(frameOrigin);
      if (origin === "transformed" || origin === "detached") return undefined;
      current = { x: current.x + origin.x, y: current.y + origin.y };
      const hit = await iframe.evaluate(parentHit, { point: current, nameChars });
      if (hit === "outside") return { kind: "outside_viewport" };
      if (hit) return { kind: "covered", ...hit };
    } catch {
      // A frame navigated or went away while it was looked at.
      return undefined;
    } finally {
      void iframe.dispose().catch(() => undefined);
    }
  }
  return { kind: "reached", root, page: current };
}

/**
 * The element's frames scrolled into view in their parents, outermost first. Chrome gives a
 * cross-site frame out of view no animation frames, so a scroll of the element itself, which waits
 * for it to hold still in its frame, would wait out its time there; the frames' own elements are in
 * documents that draw. Best effort: the next look says whether it is in view.
 */
export async function revealFrames(chain: readonly Frame[], timeout: number): Promise<void> {
  for (const frame of chain.toReversed()) {
    const iframe = await frame.frameElement().catch(() => undefined);
    if (!iframe) return;
    try {
      await iframe.scrollIntoViewIfNeeded({ timeout });
    } catch {
      // Not visible, or gone: the next look says so.
    } finally {
      void iframe.dispose().catch(() => undefined);
    }
  }
}

/** Pointer input on the target of a cross-site frame of a restored document, at that frame's own coordinates. */
export class FrameTarget {
  private constructor(
    readonly page: Page,
    /** The frame with a target of its own (the local root) that takes the input. */
    readonly frame: Frame,
    private readonly session: CDPSession,
  ) {}

  private static async open(page: Page, frame: Frame): Promise<FrameTarget | undefined> {
    const session = await page
      .context()
      .newCDPSession(frame)
      .catch(() => undefined);
    return session && new FrameTarget(page, frame, session);
  }

  /**
   * The target for an element of a cross-site frame of a document the tab shows restored from the
   * back/forward cache: the nearest frame of `chain` (frameChain) with a target of its own, and how
   * many frames of the chain, the element's first, render in it. Undefined for any other element.
   */
  static async forElement(page: Page, chain: readonly Frame[]): Promise<{ target: FrameTarget; inRoot: number } | undefined> {
    if (!showsRestoredDocument(page) || !chain.length) return undefined;
    for (let index = 0; index < chain.length; index++) {
      const target = await FrameTarget.open(page, chain[index]!);
      if (target) return { target, inRoot: index + 1 };
    }
    return undefined;
  }

  /**
   * The target for a point of the page (viewport CSS pixels) that falls in a cross-site frame of a
   * document the tab shows restored from the back/forward cache: the deepest frame with a target of
   * its own under the point, the point in its viewport (`local`), and where that viewport starts in
   * the page's (`offset`). `reuse` is kept when the point is in its frame. Undefined for any other
   * point, and where an element transforms or zooms a frame on the way.
   */
  static async at(page: Page, point: Point, reuse?: FrameTarget): Promise<{ target: FrameTarget; local: Point; offset: Point } | undefined> {
    if (!showsRestoredDocument(page)) return undefined;
    const path: { frame: Frame; local: Point }[] = [];
    let frame = page.mainFrame();
    let local = point;
    for (let depth = 0; depth < 8; depth++) {
      const found = await frame.evaluateHandle(iframeAt, local).catch(() => undefined);
      const iframe = found?.asElement();
      if (!iframe) {
        void found?.dispose().catch(() => undefined);
        break;
      }
      try {
        const origin = await iframe.evaluate(frameOrigin).catch(() => "detached" as const);
        if (origin === "transformed") return undefined;
        const child = origin === "detached" ? null : await iframe.contentFrame().catch(() => null);
        if (!child || origin === "detached") break;
        local = { x: local.x - origin.x, y: local.y - origin.y };
        frame = child;
        path.push({ frame, local });
      } finally {
        void iframe.dispose().catch(() => undefined);
      }
    }
    // The deepest frame on the way with a target of its own: its renderer finds the rest.
    for (const step of path.toReversed()) {
      const offset = { x: point.x - step.local.x, y: point.y - step.local.y };
      if (reuse && reuse.frame === step.frame) return { target: reuse, local: step.local, offset };
      const target = await FrameTarget.open(page, step.frame);
      if (target) return { target, local: step.local, offset };
    }
    return undefined;
  }

  private mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel", point: Point, extra: Record<string, unknown>) {
    return this.session.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
  }

  /**
   * The pointer moved to `point`, with `buttons` (buttonBits) held. The move names a button held, as
   * Playwright's mouse does: Chrome starts an HTML drag only from a move with its button.
   */
  move(point: Point, buttons = 0, modifiers = 0) {
    const button = buttons & BUTTON_BITS.left ? "left" : buttons & BUTTON_BITS.right ? "right" : buttons & BUTTON_BITS.middle ? "middle" : "none";
    return this.mouse("mouseMoved", point, { button, buttons, modifiers });
  }

  press(point: Point, button: Button, clickCount: number, buttons: number, modifiers = 0) {
    return this.mouse("mousePressed", point, { button, buttons, clickCount, modifiers });
  }

  release(point: Point, button: Button, clickCount: number, buttons: number, modifiers = 0) {
    return this.mouse("mouseReleased", point, { button, buttons, clickCount, modifiers });
  }

  wheel(point: Point, deltaX: number, deltaY: number, modifiers = 0) {
    return this.mouse("mouseWheel", point, { deltaX, deltaY, modifiers });
  }

  /** A click at `point`, as Playwright's mouse makes one: a move, then a press and a release per click. */
  async click(point: Point, button: Button, clickCount: number): Promise<void> {
    await this.move(point);
    for (let count = 1; count <= clickCount; count++) {
      await this.press(point, button, count, BUTTON_BITS[button]);
      await this.release(point, button, count, 0);
    }
  }

  /** The pointer moved to `point`, with the modifier keys held as the page's keyboard presses them. */
  async hover(point: Point, modifiers: Modifier[]): Promise<void> {
    for (const modifier of modifiers) await this.page.keyboard.down(modifier);
    try {
      await this.move(point, 0, modifierBits(modifiers));
    } finally {
      for (const modifier of modifiers.toReversed()) await this.page.keyboard.up(modifier);
    }
  }

  /** An HTML drag and drop event at `point`, with the data of the drag that DragInterception caught (CDP's Input.DragData). */
  drag(type: "dragEnter" | "dragOver" | "drop" | "dragCancel", point: Point, data: unknown, modifiers = 0) {
    // The data comes from Chrome's own Input.dragIntercepted event, as it was.
    return this.session.send("Input.dispatchDragEvent", { type, x: point.x, y: point.y, data: data as never, modifiers });
  }

  dispose(): void {
    void this.session.detach().catch(() => undefined);
  }
}

/**
 * HTML drag and drop that input on a frame's target starts. Chrome hands a drag that a page's frame
 * starts to the page's DevTools sessions that intercept drags, as Playwright's mouse has it do for
 * the page; this one is the runtime's own session of the page, for one press of the mouse. Without
 * it, Chrome would start its own drag loop and end it without a drop.
 */
export class DragInterception {
  private caught: unknown;
  private heard?: () => void;
  private constructor(private readonly session: CDPSession) {}

  static async start(page: Page): Promise<DragInterception | undefined> {
    const session = await page
      .context()
      .newCDPSession(page)
      .catch(() => undefined);
    if (!session) return undefined;
    const interception = new DragInterception(session);
    session.on("Input.dragIntercepted", (event) => {
      interception.caught = event.data;
      interception.heard?.();
    });
    try {
      await session.send("Input.setInterceptDrags", { enabled: true });
      return interception;
    } catch {
      void session.detach().catch(() => undefined);
      return undefined;
    }
  }

  /** The data of the drag Chrome handed over, once the page started one. */
  get data(): unknown {
    return this.caught;
  }

  /**
   * The drag's data, waiting up to `ms` for it: Chrome hands a drag over a moment after the move
   * that started it, often after the move's own answer. Undefined when no drag started.
   */
  async wait(ms: number): Promise<unknown> {
    if (this.caught) return this.caught;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.heard = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    this.heard = undefined;
    return this.caught;
  }

  async stop(): Promise<void> {
    await this.session.send("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
    void this.session.detach().catch(() => undefined);
  }
}

/**
 * A drag with the left button from `from` to `to` (in `steps` moves) on one frame's target, as
 * Playwright's mouse makes one on the page: HTML drag and drop that it starts is carried on with
 * drag events and dropped at `to`.
 */
export async function dragOnTarget(target: FrameTarget, from: Point, to: Point, steps: number, modifiers = 0): Promise<void> {
  const interception = await DragInterception.start(target.page);
  let entered = false;
  try {
    await target.move(from, 0, modifiers);
    await target.press(from, "left", 1, BUTTON_BITS.left, modifiers);
    const count = Math.max(1, Math.round(steps));
    for (let step = 1; step <= count; step++) {
      const point = { x: from.x + ((to.x - from.x) * step) / count, y: from.y + ((to.y - from.y) * step) / count };
      const data = interception?.data;
      if (data) {
        await target.drag(entered ? "dragOver" : "dragEnter", point, data, modifiers);
        entered = true;
      } else await target.move(point, BUTTON_BITS.left, modifiers);
    }
    // Chrome hands a drag over on its own session, a moment after the move that started it.
    const data = await interception?.wait(DRAG_HANDOVER_MS);
    if (data) {
      if (!entered) await target.drag("dragEnter", to, data, modifiers);
      await target.drag("drop", to, data, modifiers);
    }
  } finally {
    await target.release(to, "left", 1, 0, modifiers).catch(() => undefined);
    await interception?.stop();
  }
}
