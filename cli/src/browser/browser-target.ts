import type { ElementHandle, Locator } from "playwright-core";

/**
 * What an action's target is and where a person would act on it (!763).
 *
 * Some inputs are not drawn where they are: a code editor such as Monaco takes
 * text through an element it keeps beneath its own drawing (a z-index below
 * zero, or a textarea clipped to nothing), and a styled checkbox hides its
 * native input under the box it draws, or clips it away beside its label. The
 * outline names that input, but a person clicks the widget drawn in its place.
 * These read-only probes say what a pointer reaches at an element's position,
 * and what kind of input the element takes. Nothing here changes the page.
 *
 * Ported from r5d-browser (r5d !643). Summaries of page elements are page data:
 * results carry them in their own fields, and runtime prose never embeds them.
 */

export type Point = { x: number; y: number };
export type Box = { left: number; top: number; right: number; bottom: number };
/**
 * Why an element is not drawn where it is, although it takes input: beneath
 * what is drawn over it, transparent, or clipped to nothing. (An element without
 * a size, or not displayed, gets no ref in the outline.)
 */
export type StandIn = "behind" | "transparent" | "clipped";
/** A bounded description of an element: its role, a label or the start of its text, never a form value. Page data. */
export type ElementSummary = { tag: string; role?: string; name?: string };

export type PointerProbe =
  | { kind: "detached" }
  | { kind: "hidden"; why: "not_rendered" | "no_size" | "clipped" }
  | { kind: "disabled" }
  | { kind: "outside_viewport"; standIn?: StandIn }
  /** A pointer at `point` reaches the element itself. */
  | { kind: "element"; point: Point; box: Box; standIn?: StandIn }
  /**
   * The element is not drawn where it is, and a widget of its own is drawn at
   * `point` (its own label, or what shares a close ancestor with it): a person's
   * click there is a click on the element's widget.
   */
  | { kind: "stand_in"; standIn: StandIn; point: Point; box: Box; widget: ElementSummary }
  /**
   * Something else is drawn at `point`. `passThrough`: the element takes no
   * pointer input (pointer-events: none), so the pointer reaches what is below.
   */
  | { kind: "covered"; point: Point; box: Box; standIn?: StandIn; passThrough?: true; cover: ElementSummary; layer?: ElementSummary };

/** Serialized into the element's frame by Playwright: self-contained, arrow functions only, and read-only. */
function probeInPage(element: Element, options: { nameChars: number }): PointerProbe {
  const parentOf = (node: Element): Element | null => {
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode() as Node & { host?: Element };
    return root.nodeType === 11 && root.host ? root.host : null;
  };
  if (!element.isConnected) return { kind: "detached" };
  const doc = element.ownerDocument;
  const view = doc.defaultView!;
  const css = (node: Element) => view.getComputedStyle(node);
  const labelsOf = (node: Element): HTMLLabelElement[] => [...((node as HTMLInputElement).labels ?? [])];
  const summarize = (node: Element, text = true): ElementSummary => {
    const role = node.getAttribute("role") ?? undefined;
    const field = node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.tagName === "SELECT";
    const password = node.tagName === "INPUT" && (node as HTMLInputElement).type === "password";
    const raw =
      node.getAttribute("aria-label") ??
      node.getAttribute("title") ??
      (field ? labelsOf(node)[0]?.textContent || (password ? "" : (node.getAttribute("placeholder") ?? "")) : text ? (node.textContent ?? "") : "");
    const name = raw.replace(/\s+/g, " ").trim().slice(0, options.nameChars);
    return { tag: node.tagName.toLowerCase(), ...(role ? { role } : {}), ...(name ? { name } : {}) };
  };
  const cut = (a: Box, b: Box): Box => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });
  const empty = (b: Box) => b.right - b.left <= 0 || b.bottom - b.top <= 0;
  const tiny = (b: Box) => b.right - b.left < 2 || b.bottom - b.top < 2;
  const viewport: Box = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
  const middle = (b: Box, fx = 0.5, fy = 0.5): Point => ({ x: b.left + (b.right - b.left) * fx, y: b.top + (b.bottom - b.top) * fy });
  const hitAt = (point: Point): Element | null => {
    let hit = doc.elementFromPoint(point.x, point.y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const within = (node: Element, ancestor: Element) => {
    for (let current: Element | null = node; current; current = parentOf(current)) if (current === ancestor) return true;
    return false;
  };
  // A separate control or layer: clicking it acts on something else.
  const separate = (node: Element) => {
    if (
      node.matches(
        'a[href], area[href], button, input, select, textarea, summary, iframe, object, embed, dialog, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"]), [aria-modal="true"], ' +
          '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="scrollbar"], [role="listbox"], [role="menu"], [role="menubar"], [role="tree"], [role="grid"], [role="dialog"], [role="alertdialog"], [role="tooltip"]',
      ) ||
      (node as Element & { editContext?: unknown }).editContext
    )
      return true;
    for (const selector of [":modal", ":popover-open"]) {
      try {
        if (node.matches(selector)) return true;
      } catch {
        // An older browser without this selector.
      }
    }
    const s = css(node);
    return s.position === "fixed" || s.position === "sticky";
  };
  /**
   * A point in one of the element's labels that a pointer reaches: clicking a
   * label acts on its control, as a person relies on for a styled checkbox or
   * file button. Nothing separate may lie between the hit and the label.
   */
  const labelPoint = (): { point: Point; label: HTMLLabelElement } | undefined => {
    for (const label of labelsOf(element)) {
      const area = cut(label.getBoundingClientRect(), viewport);
      if (empty(area)) continue;
      const point = middle(area);
      const hit = hitAt(point);
      if (!hit || !within(hit, label)) continue;
      let clear = true;
      for (let node: Element | null = hit; node && node !== label; node = parentOf(node))
        if (node !== element && separate(node)) {
          clear = false;
          break;
        }
      if (clear) return { point, label };
    }
    return undefined;
  };

  if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") return { kind: "disabled" };
  const style = css(element);
  if (style.display === "none" || style.visibility !== "visible") return { kind: "hidden", why: "not_rendered" };
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { kind: "hidden", why: "no_size" };

  const box: Box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  // Where the element is drawn: its box, cut by the overflow of each box that
  // contains it (an absolutely positioned element escapes the overflow of
  // static ancestors). `fixed` keeps only cuts that scrolling cannot undo.
  let drawn = box;
  let fixed = box;
  let position = style.position;
  for (let node = parentOf(element); node && node !== doc.body && node !== doc.documentElement; node = parentOf(node)) {
    const s = css(node);
    const holdsFixed = s.transform !== "none" || s.perspective !== "none" || s.filter !== "none" || /paint|layout|strict|content/.test(s.contain);
    const contains = position === "fixed" ? holdsFixed : position === "absolute" ? s.position !== "static" || holdsFixed : true;
    if (!contains) continue;
    position = s.position;
    if ((s.overflowX === "visible" && s.overflowY === "visible") || s.display === "inline" || s.display === "contents") continue;
    const outer = node.getBoundingClientRect();
    const inner: Box = {
      left: outer.left + node.clientLeft,
      top: outer.top + node.clientTop,
      right: outer.left + node.clientLeft + node.clientWidth,
      bottom: outer.top + node.clientTop + node.clientHeight,
    };
    drawn = cut(drawn, inner);
    const scrollsX = /auto|scroll/.test(s.overflowX),
      scrollsY = /auto|scroll/.test(s.overflowY);
    fixed = {
      left: scrollsX ? fixed.left : Math.max(fixed.left, inner.left),
      right: scrollsX ? fixed.right : Math.min(fixed.right, inner.right),
      top: scrollsY ? fixed.top : Math.max(fixed.top, inner.top),
      bottom: scrollsY ? fixed.bottom : Math.min(fixed.bottom, inner.bottom),
    };
  }
  // The element's own clip, as visually hidden (screen reader only) styles use.
  const clip = /^rect\(/.test(style.clip) && (style.position === "absolute" || style.position === "fixed") ? style.clip.match(/-?[\d.]+/g)?.map(Number) : undefined;
  if (clip?.length === 4) fixed = cut(fixed, { left: box.left + clip[3]!, top: box.top + clip[0]!, right: box.left + clip[1]!, bottom: box.top + clip[2]! });
  const inset = /^inset\(([\d.]+)%\)$/.exec(style.clipPath);
  if (inset && Number(inset[1]) >= 50) fixed = { ...fixed, right: fixed.left };
  let opacity = 1;
  for (let node: Element | null = element; node; node = parentOf(node)) opacity *= Number.parseFloat(css(node).opacity);
  const standIn: StandIn | undefined = tiny(fixed) || tiny(box) ? "clipped" : opacity < 0.05 ? "transparent" : Number.parseInt(style.zIndex, 10) < 0 ? "behind" : undefined;
  // Only an element that takes input has a widget drawn in its place: a code
  // editor's text input, a styled checkbox. A button or link that is not drawn
  // where it is gets no click through whatever is drawn there instead.
  const takesInput =
    element.matches('input:not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]), textarea, select') ||
    !!(element as Element & { editContext?: unknown }).editContext ||
    (element as HTMLElement).isContentEditable ||
    /^(textbox|searchbox|combobox|spinbutton|checkbox|radio|switch)$/.test(element.getAttribute("role") ?? "");
  /** The stand-in's label, where a person clicks a visually hidden checkbox. */
  const viaLabel = (reason: StandIn): PointerProbe | undefined => {
    const found = takesInput ? labelPoint() : undefined;
    return found ? { kind: "stand_in", standIn: reason, point: found.point, box, widget: summarize(found.label) } : undefined;
  };
  // Nothing of a clipped element is drawn, not even where it sits: its label
  // is what a person clicks, when it has one.
  if (standIn === "clipped") {
    const label = viaLabel(standIn);
    if (label) return label;
  }

  // A person points at the middle of what they see; a clipped stand-in is seen
  // nowhere, so its widget is pointed at where the stand-in sits.
  const area = cut(standIn === "clipped" ? box : drawn, viewport);
  if (empty(area)) return (standIn && standIn !== "clipped" && viaLabel(standIn)) || { kind: "outside_viewport", ...(standIn ? { standIn } : {}) };
  const center = middle(area);
  const first = hitAt(center);
  if (!first) return { kind: "outside_viewport", ...(standIn ? { standIn } : {}) };
  if (within(first, element)) return { kind: "element", point: center, box, ...(standIn ? { standIn } : {}) };

  if (standIn && takesInput) {
    const chain: Element[] = [];
    for (let node: Element | null = element; node; node = parentOf(node)) chain.push(node);
    /**
     * The widget the element shares with what a pointer hits: their closest
     * common ancestor, near the element and below the page's body, with no
     * separate control or layer between it and the hit. The element's own label
     * takes its clicks, as labels do.
     */
    const sharedWidget = (hit: Element): Element | undefined => {
      let widget: Element | undefined;
      let depth = -1;
      for (let node: Element | null = hit; node; node = parentOf(node)) {
        depth = chain.indexOf(node);
        if (depth >= 0) {
          widget = node;
          break;
        }
      }
      if (!widget || depth > 3 || widget === doc.body || widget === doc.documentElement) return undefined;
      for (let node: Element | null = hit; node && node !== widget; node = parentOf(node)) {
        if (node.tagName === "LABEL") {
          if ((node as HTMLLabelElement).control === element) continue;
          return undefined;
        }
        if (separate(node)) return undefined;
      }
      return widget;
    };
    // The widget as the outline names it: the nearest of it and its closest
    // ancestors with a role or label (Monaco's role=code editor).
    const named = (widget: Element) => {
      let node: Element | null = widget;
      for (let level = 0; node && level < 3 && node !== doc.body; level++, node = parentOf(node))
        if (node.getAttribute("role") || node.getAttribute("aria-label")) return node;
      return widget;
    };
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]] as const) {
      const point = middle(area, fx, fy);
      const hit = hitAt(point);
      if (!hit) continue;
      if (within(hit, element)) return { kind: "element", point, box, standIn };
      const widget = sharedWidget(hit);
      if (widget) return { kind: "stand_in", standIn, point, box, widget: summarize(named(widget), widget.tagName === "LABEL") };
    }
    const label = standIn === "clipped" ? undefined : viaLabel(standIn);
    if (label) return label;
  }
  // Nothing of a clipped element is drawn, and no widget of its own is drawn
  // where it sits: a person sees nothing to click.
  if (standIn === "clipped") return { kind: "hidden", why: "clipped" };
  let layer: Element | undefined;
  for (let node: Element | null = first; node && node !== doc.body && node !== doc.documentElement; node = parentOf(node)) {
    const s = css(node);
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
    kind: "covered",
    point: center,
    box,
    ...(standIn ? { standIn } : {}),
    ...(style.pointerEvents === "none" ? { passThrough: true as const } : {}),
    cover: summarize(first),
    ...(layer && layer !== first ? { layer: summarize(layer) } : {}),
  };
}

/** How much of a name results keep. */
export const NAME_CHARS = 80;

/** What a pointer reaches at the element's position now. Read-only. */
export async function probePointer(target: ElementHandle | Locator, timeout = 5_000): Promise<PointerProbe> {
  const options = { nameChars: NAME_CHARS };
  return "count" in target ? await target.evaluate(probeInPage, options, { timeout }) : await target.evaluate(probeInPage, options);
}

/**
 * The kind of input an element takes. `text`: a text field whose value
 * form_input sets. `editcontext` and `custom_textbox`: an element that takes
 * typed text but holds no value to set, such as an EditContext (Monaco's input)
 * or a custom role=textbox; a person clicks it and types.
 */
export type InputKind = { tag: string } & (
  | { kind: "select"; multiple: boolean; options: { value: string; label: string }[] }
  | { kind: "checkable" }
  | { kind: "text" }
  | { kind: "contenteditable" }
  | { kind: "editcontext" }
  | { kind: "custom_textbox"; role: string }
  | { kind: "other" }
);

function inputKindInPage(element: Element): InputKind {
  const tag = element.tagName.toLowerCase();
  if (element instanceof HTMLSelectElement)
    return {
      tag,
      kind: "select",
      multiple: element.multiple,
      options: [...element.options].map((option) => ({ value: option.value, label: option.label.trim() })),
    };
  if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) return { tag, kind: "checkable" };
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return { tag, kind: "text" };
  if ((element as Element & { editContext?: unknown }).editContext) return { tag, kind: "editcontext" };
  if (element instanceof HTMLElement && element.isContentEditable) return { tag, kind: "contenteditable" };
  const role = element.getAttribute("role");
  if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton") return { tag, kind: "custom_textbox", role };
  return { tag, kind: "other" };
}

export async function inputKind(target: Locator, timeout = 5_000): Promise<InputKind> {
  return await target.evaluate(inputKindInPage, undefined, { timeout });
}

/** Whether focus is in the element: itself, inside it, or in its shadow tree. */
export async function focusWithin(target: ElementHandle | Locator): Promise<boolean> {
  const check = (element: Element) => {
    let active = element.ownerDocument.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    for (let node: Element | null = active; node; node = node.parentElement ?? ((node.getRootNode() as Node & { host?: Element }).host ?? null))
      if (node === element) return true;
    return false;
  };
  return "count" in target ? await target.evaluate(check, undefined, { timeout: 2_000 }) : await target.evaluate(check);
}

/**
 * The element that has focus in the page, through same-origin frames and open
 * shadow roots, and whether it takes text. Read before typing so a result can
 * say where the text went. Page data. `otherOrigin`: focus is in a frame whose
 * document cannot be read, so what takes the text there is unknown.
 */
export type FocusedElement = ElementSummary & { takesText: boolean; editor?: true; otherOrigin?: true };
export function focusedElementInPage(nameChars: number): FocusedElement | null {
  let doc: Document = document;
  let active: Element | null = doc.activeElement;
  for (;;) {
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const frame = active as HTMLIFrameElement | null;
    if (frame && (frame.tagName === "IFRAME" || frame.tagName === "FRAME")) {
      let inner: Document | null = null;
      try {
        inner = frame.contentDocument;
      } catch {
        inner = null;
      }
      if (!inner) return { tag: frame.tagName.toLowerCase(), takesText: false, otherOrigin: true };
      if (!inner.activeElement) break;
      doc = inner;
      active = inner.activeElement;
      continue;
    }
    break;
  }
  if (!active || active === doc.body || active === doc.documentElement) return null;
  const style = doc.defaultView!.getComputedStyle(active);
  const editContext = !!(active as Element & { editContext?: unknown }).editContext;
  const field = active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && !/^(checkbox|radio|button|submit|reset|image|file|color|range|hidden)$/i.test((active as HTMLInputElement).type));
  const takesText = editContext || field || (active as HTMLElement).isContentEditable || /^(textbox|searchbox|combobox|spinbutton)$/.test(active.getAttribute("role") ?? "");
  // A code editor's input: an EditContext, or a text field drawn under its
  // widget, transparent, or clipped to nothing (CodeMirror 5, Ace).
  let clipped = false;
  if (field) {
    const box = active.getBoundingClientRect();
    clipped = box.width < 2 || box.height < 2;
    for (let node = active.parentElement, level = 0; !clipped && node && level < 3; node = node.parentElement, level++) {
      const s = doc.defaultView!.getComputedStyle(node);
      clipped = (s.overflowX !== "visible" || s.overflowY !== "visible") && (node.clientWidth < 2 || node.clientHeight < 2);
    }
  }
  const editor = editContext || (field && (Number.parseInt(style.zIndex, 10) < 0 || Number.parseFloat(style.opacity) < 0.05 || clipped));
  const role = active.getAttribute("role") ?? undefined;
  const password = active.tagName === "INPUT" && (active as HTMLInputElement).type === "password";
  const label = (active as HTMLInputElement).labels?.[0]?.textContent;
  const raw =
    active.getAttribute("aria-label") ??
    active.getAttribute("title") ??
    (active.tagName === "INPUT" || active.tagName === "TEXTAREA" ? label || (password ? "" : (active.getAttribute("placeholder") ?? "")) : "");
  const name = raw.replace(/\s+/g, " ").trim().slice(0, nameChars);
  return { tag: active.tagName.toLowerCase(), ...(role ? { role } : {}), ...(name ? { name } : {}), takesText, ...(editor ? { editor: true as const } : {}) };
}

/** A result's view of a focused element: what it is, without the runtime's own flags. */
export const focusedView = (focused: FocusedElement): ElementSummary & { takesText?: boolean; otherOrigin?: true } =>
  focused.otherOrigin
    ? { tag: focused.tag, otherOrigin: true }
    : {
        tag: focused.tag,
        ...(focused.role ? { role: focused.role } : {}),
        ...(focused.name ? { name: focused.name } : {}),
        takesText: focused.takesText,
      };

const STAND_IN_STATE: Record<StandIn, string> = {
  behind: "it is drawn underneath other content (a z-index below zero)",
  transparent: "it is transparent",
  clipped: "it is clipped to nothing",
};
/** What a refusal says about a stand-in that no widget of its own is drawn over. Constant text. */
export const standInState = (standIn: StandIn) => STAND_IN_STATE[standIn];

/**
 * Why a pointer action cannot reach an element, and what to do instead, in the
 * runtime's own constant words; what covers it is page data, in `cover` and
 * `layer` of the result. `reason` is a stable token for results.
 */
export function pointerProblem(probe: PointerProbe): { reason: string; problem: string; next: string } {
  switch (probe.kind) {
    case "detached":
      return { reason: "detached", problem: "it is no longer in the page", next: "Read the page again and use a current ref." };
    case "hidden":
      return {
        reason: "hidden",
        problem:
          probe.why === "no_size"
            ? "it has no size on the page"
            : probe.why === "clipped"
              ? "it is clipped to nothing by what contains it (overflow or clip), so nothing of it is drawn"
              : "it is not displayed (display: none or visibility: hidden)",
        next: "Open what shows it, such as a menu, tab or disclosure, or use a control the page shows.",
      };
    case "disabled":
      return { reason: "disabled", problem: "it is disabled", next: "Do what enables it first, such as filling required fields, then read the page again." };
    case "outside_viewport":
      return {
        reason: "outside_viewport",
        problem: "it could not be scrolled into the visible part of the page",
        next: "Scroll the part of the page that holds it with browser_scroll, then read the page again.",
      };
    case "covered":
      if (probe.passThrough)
        return {
          reason: "no_pointer_input",
          problem: "it takes no pointer input (pointer-events: none), so a click at its position reaches the element named in cover",
          next: "Click the control the page draws there, as browser_read_page or a screenshot shows it.",
        };
      return {
        reason: "covered",
        problem: "another element covers it at its position: cover names it, and layer the dialog, banner or fixed layer it belongs to",
        next: "Deal with what covers it first, for example close or accept a dialog, menu or banner, or wait for it to go; then read the page again.",
      };
    case "element":
    case "stand_in":
      return {
        reason: "unstable",
        problem: "it kept moving or changing while the action waited",
        next: "Wait for the page to settle (browser_wait_for), then read it again.",
      };
  }
}
