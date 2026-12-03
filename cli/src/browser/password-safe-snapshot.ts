import { createRequire } from "node:module";
import type { Page } from "playwright-core";
import { DOM_REF_FRAME_ROOT, REF_PATTERN } from "../../../shared/browser-refs";
import { settleRestoredFrames } from "./restored-frames";
import { moveLineBox, snapshotLine } from "./snapshot-line";

// Resolve beside the installed ESM bundle, not Bun's build-time __filename.
const requirePlaywright = createRequire(import.meta.url);
const SUPPORTED_PLAYWRIGHT_VERSION = "1.63.0";
const DEFAULT_TIMEOUT_MS = 10_000;
const UNAVAILABLE = "Password-safe browser snapshots are unavailable with this Playwright runtime. Update r5d-browser before retrying.";
/** Visible query matches described (and given a ref) per frame; more are only counted. */
export const MAX_MATCH_DETAILS = 1000;

export type PasswordSafeSnapshotOptions = {
  mode?: "ai";
  boxes?: boolean;
  timeout?: number;
  scope?: string;
  scopeName?: string;
  query?: string;
  queryName?: string;
  exact?: boolean;
  scopeExact?: boolean;
  frames?: string[];
};
type RenderOptions = Omit<PasswordSafeSnapshotOptions, "timeout" | "frames"> & {
  // Ref scopes are resolved before capture; retain their Element query boundary
  // even though `scope` is cleared to avoid resolving the ref a second time.
  rootIsScope?: boolean;
  /** Describe the query's visible matches without capturing an outline (action targets, !734). */
  matchesOnly?: boolean;
  maxMatches: number;
  /** DOM_REF_FRAME_ROOT, passed in because this callback is serialized into the page. */
  frameRoot: string;
  /** The main frame's sequence number as Playwright knows it when the capture starts (!791). */
  mainFrameSeq?: number;
};
/** States of a match, as the outline renders them (true and "mixed" only, like Playwright). */
export type MatchStates = { checked?: true | "mixed"; disabled?: true; expanded?: true; selected?: true; pressed?: true | "mixed"; level?: number; active?: true };
/**
 * A visible query match, described inside the masked capture (page data, !734).
 * `ref` is the element's outline ref, or a DOM-backed ref (`d12`, `f1d3`) when
 * the outline gives it none. Role and name are the ones the outline computes.
 */
export type CapturedMatch = {
  ref: string;
  role: string;
  name: string;
  /** A form field's value (masked like the outline: a password reads "[redacted]"). */
  value?: string;
  /** The start of its text, when that differs from its name. */
  text?: string;
  states: MatchStates;
  /** CSS pixels in the viewport of the element's own frame, like the boxes Playwright renders. */
  box: { x: number; y: number; width: number; height: number };
  /** Outline captures: refs of its ancestors, nearest first, that place it among the outline's rows. */
  ancestors?: string[];
};
type FrameSnapshot = {
  text: string;
  iframeRefs: string[];
  iframeDepths: Record<string, number>;
  priorityRefs?: string[];
  matches?: CapturedMatch[];
  /** Visible matches, including those past maxMatches. */
  matchCount?: number;
  hiddenMatchCount?: number;
  invalidQuery?: true;
  scopeMatchCount?: number;
  /** The frame's viewport size (innerWidth/innerHeight), to check that its iframe draws it at its own scale (!835). */
  viewport?: { width: number; height: number };
};
/**
 * A match of the document. `box` is in CSS pixels of the page's viewport (!835): a frame's boxes
 * are moved by where the frame's viewport is drawn on the page, and left out for a frame whose
 * position is not a shift of the page's (`framesWithoutBoxes`).
 */
export type DocumentMatch = Omit<CapturedMatch, "box"> & { box?: CapturedMatch["box"]; framePath: string[] };
/** Why the elements of a frame (and of the frames in it) have no boxes. */
export type FrameWithoutBoxes = { framePath: string[]; reason: "transformed" | "unknown" };
export type SnapshotDocument = {
  text: string;
  priorityRefs: string[];
  /** Described visible matches of every captured frame, each frame in DOM order. */
  matches: DocumentMatch[];
  matchCount: number;
  frames: { ref: string; path: string[] }[];
  unavailableFrames: string[];
  scopeMatchCount?: number;
  /** The page shows a document restored from the back/forward cache, some of whose frames Playwright could not learn (!791, !794). */
  restoredFromCache?: boolean;
  /**
   * Frames whose boxes (outline boxes, match boxes) were left out, outermost only (!835): a frame
   * that an element transforms or zooms, or whose iframe could not be measured. `[]` is the frame
   * a read started in (its `frames` selection or its ref scope).
   */
  framesWithoutBoxes?: FrameWithoutBoxes[];
};
type SnapshotIndex = { info: Map<string, { element: Element; nameFromContentRefs?: string[] }>; refs: Map<Element, string> };
/** DOM-backed refs of one frame document, kept on its injected script (utility world), with the prefix they were made under. */
type DomRefRegistry = { next: number; prefix?: string; byRef: Map<string, Element>; byElement: WeakMap<Element, string> };
type InjectedSnapshotContext = {
  elements: Element[];
  injected: {
    ariaSnapshotJSON: (root: Element, options: { mode: "ai"; boxes?: boolean }) => { json: any[]; iframeRefs: string[]; iframeDepths: Record<string,number> };
    _lastAriaSnapshotForQuery?: SnapshotIndex;
    /** Playwright's sequence number of the frame: its refs are prefixed `f<seq>` when nonzero. */
    _frameSeq?: number;
    __browserMcpDomRefs?: DomRefRegistry;
    utils?: { getAriaRole?: (element: Element) => string | null; getElementAccessibleNameText?: (element: Element, includeHidden: boolean) => string };
    parseSelector: (selector: string) => unknown;
    querySelectorAll: (selector: unknown, root: Element | Document) => Element[];
    elementState: (element: Element, state: "visible") => { matches: boolean };
  };
};
type ServerFrame = {
  /** Playwright's sequence number of the frame: a new one for every document of the main frame, restored ones included. */
  seq?: unknown;
  selectors: {
    callOnSelector: <Argument, Result>(
      selector: string,
      options: { strict: boolean },
      callback: (context: InjectedSnapshotContext, argument: Argument) => Result,
      argument: Argument,
    ) => Promise<Captured<Result>>;
  };
  /** The parent frame, and the iframe element that shows this frame in it (an element handle of the parent). */
  parentFrame?: () => ServerFrame | null;
  frameElement?: (progress: { race: <T>(promise: Promise<T> | Promise<T>[]) => Promise<T> }) => Promise<ServerElementHandle>;
};
type ServerElementHandle = { evaluateInUtility?: (callback: (context: unknown) => unknown, argument: null) => Promise<unknown>; dispose?: () => void };
/** What a callback returned in the frame a selector resolved to, or null when nothing matched. */
type Captured<Result> = { frame: ServerFrame; info: { world: string }; result: Result } | null;

/**
 * Where a frame's document is drawn in its parent's viewport: its iframe's content box, in CSS
 * pixels of the parent, and the size of the parent's own viewport (checked against the parent's
 * iframe where the parent itself was not captured: `frames`, ref scopes).
 */
type FrameGeometry = { x: number; y: number; width: number; height: number; parentViewport: { width: number; height: number } };
/**
 * Where a captured frame's viewport is in the page's viewport (!835): its boxes move by x/y, and
 * its own viewport must be width × height to be drawn at the page's scale. PAGE is the page's own
 * viewport. null: the frame's boxes are left out (it is transformed, or could not be measured).
 */
type Placement = { x: number; y: number; width?: number; height?: number } | null;
const PAGE: Placement = { x: 0, y: 0 };
/** Drawn sizes within this many CSS pixels count as equal: frames are laid out at whole pixels. */
const SCALE_TOLERANCE = 1.5;
/** The progress Playwright's frameElement() races its lookup with; the snapshot's deadline bounds it. */
const FRAME_ELEMENT_PROGRESS = { race: <T>(promise: Promise<T> | Promise<T>[]): Promise<T> => Promise.race(Array.isArray(promise) ? promise : [promise]) };
const finite = (value: unknown, keys: string[]) =>
  !!value && typeof value === "object" && keys.every((key) => Number.isFinite((value as Record<string, unknown>)[key]));
const isGeometry = (value: unknown): value is FrameGeometry =>
  finite(value, ["x", "y", "width", "height"]) && finite((value as { parentViewport?: unknown }).parentViewport, ["width", "height"]);
/**
 * Whether a frame's viewport is drawn at the page's scale: as large as its iframe's content box.
 * An iframe that draws its document at another size (an SVG viewBox, a zoom its styles do not
 * show) scales it, and such a frame has no page coordinates.
 */
const drawnAtScale = (size: { width?: number; height?: number }, viewport: { width: number; height: number }) =>
  size.width === undefined ||
  size.height === undefined ||
  (Math.abs(viewport.width - size.width) <= SCALE_TOLERANCE && Math.abs(viewport.height - size.height) <= SCALE_TOLERANCE);

/**
 * Where an iframe's document is drawn in its parent's viewport (!835): its content box, the border
 * box less border and padding, as the frame's own coordinates start there. "transformed" when the
 * iframe or an ancestor (through slots and shadow roots) transforms it other than by a 2D
 * translation, or zooms it: its coordinates are then no shift of the parent's. Serialized by
 * Playwright into the parent's utility world, as a callOnSelector callback ({elements}) or through
 * an element handle's evaluateInUtility ([injected, element]): self-contained and read-only.
 */
function iframeGeometryInUtilityWorld(context: unknown): FrameGeometry | "transformed" | "detached" {
  const iframe = (Array.isArray(context) ? context[1] : (context as { elements?: Element[] } | null)?.elements?.[0]) as Element | undefined;
  const view = iframe?.ownerDocument?.defaultView;
  if (!iframe || !iframe.isConnected || !view) return "detached";
  const zoom = (iframe as Element & { currentCSSZoom?: unknown }).currentCSSZoom;
  if (typeof zoom === "number" && zoom !== 1) return "transformed";
  const translation = (transform: string) => {
    if (transform === "none") return true;
    try {
      const matrix = new view.DOMMatrixReadOnly(transform);
      return matrix.is2D && matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1;
    } catch {
      return false;
    }
  };
  for (let node: Element | null = iframe; node; node = node.assignedSlot ?? node.parentElement ?? ((node.parentNode as ShadowRoot | null)?.host ?? null)) {
    const style = view.getComputedStyle(node);
    if (
      !translation(style.transform) ||
      style.scale !== "none" ||
      style.rotate !== "none" ||
      style.translate.trim().split(/\s+/).length > 2 ||
      (style.offsetPath || "none") !== "none"
    )
      return "transformed";
  }
  const box = iframe.getBoundingClientRect();
  const style = view.getComputedStyle(iframe);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const left = px(style.borderLeftWidth) + px(style.paddingLeft);
  const top = px(style.borderTopWidth) + px(style.paddingTop);
  return {
    x: box.left + left,
    y: box.top + top,
    width: box.width - left - px(style.borderRightWidth) - px(style.paddingRight),
    height: box.height - top - px(style.borderBottomWidth) - px(style.paddingBottom),
    parentViewport: { width: view.innerWidth, height: view.innerHeight },
  };
}

function isServerFrame(value: unknown): value is ServerFrame {
  return !!value && typeof (value as ServerFrame).selectors?.callOnSelector === "function";
}

/**
 * This function is serialized by Playwright and runs synchronously in its isolated
 * utility world. Never move snapshot generation outside this callback or await
 * between installing and restoring the descriptors: that would introduce races.
 *
 * Only this world's reads are masked. The live form's values, setters, attributes,
 * main-world JavaScript, and input/change events are untouched. Masking at the
 * source also protects computed accessible names and nodes that have no aria ref.
 *
 * Query matches are described here too, while the masks apply (!734): each
 * visible match gets its outline ref or, when the outline gives it none, a
 * DOM-backed ref kept in a registry on this frame's injected script. The
 * registry's refs are added to Playwright's ref index after every capture, so
 * `aria-ref=d4` resolves like `aria-ref=e4` while the element stays connected.
 * `matchesOnly` describes the matches of the document without capturing an
 * outline, for action targets.
 */
function captureInUtilityWorld({ elements, injected }: InjectedSnapshotContext, options: RenderOptions): FrameSnapshot {
  const root = elements[0];
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  const typeDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "type");
  const attributeDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "getAttribute");
  if (
    !root ||
    typeof injected.ariaSnapshotJSON !== "function" ||
    !valueDescriptor?.configurable ||
    typeof valueDescriptor.get !== "function" ||
    typeof typeDescriptor?.get !== "function" ||
    !attributeDescriptor?.configurable ||
    typeof attributeDescriptor.value !== "function"
  ) {
    throw new Error("Password-safe snapshot utility APIs are unavailable.");
  }

  const readValue = valueDescriptor.get;
  const readType = typeDescriptor.get;
  const readAttribute = attributeDescriptor.value as Element["getAttribute"];
  const isPassword = (element: Element): boolean => element instanceof HTMLInputElement && readType.call(element) === "password";
  // The JSON of the latest capture: match states come from it (!734).
  let lastJson: any[] = [];
  try {
    Object.defineProperty(HTMLInputElement.prototype, "value", {
      ...valueDescriptor,
      get(this: HTMLInputElement): string {
        const value = readValue.call(this) as string;
        return value && isPassword(this) ? "[redacted]" : value;
      },
    });
    Object.defineProperty(Element.prototype, "getAttribute", {
      ...attributeDescriptor,
      value(this: Element, name: string): string | null {
        const value = readAttribute.call(this, name);
        // Accessible names of an input with an overridden spinbutton/slider role
        // can read its value attribute instead of its value property.
        return value && String(name).toLowerCase() === "value" && isPassword(this) ? "[redacted]" : value;
      },
    });
    const render = { mode: "ai" as const, boxes: options.boxes };
    // A document restored from the back/forward cache (!791) is shown under a new sequence number
    // of its frame, while this world comes back as it was, with the refs Playwright gave its
    // elements (`_ariaRef`, which it reuses while an element's role and name stay the same) under
    // the number from before, which Playwright no longer resolves. The main frame takes its number
    // as Playwright knows it now (never an older one); elements forget refs made under another
    // number, and the capture numbers them afresh.
    if (window.top === window && typeof options.mainFrameSeq === "number" && options.mainFrameSeq > (injected._frameSeq ?? 0)) injected._frameSeq = options.mainFrameSeq;
    const prefix = injected._frameSeq ? `f${injected._frameSeq}` : "";
    const ownRef = new RegExp(`^${prefix}[ed]\\d+$`);
    const snapshotJSON = (element: Element) => {
      const result = injected.ariaSnapshotJSON(element, render);
      const stale = [...(injected._lastAriaSnapshotForQuery?.info ?? [])].filter(([ref]) => !ownRef.test(ref));
      if (!stale.length) return result;
      for (const [, item] of stale) delete (item.element as Element & { _ariaRef?: unknown })._ariaRef;
      return injected.ariaSnapshotJSON(element, render);
    };
    // Roles that are controls by themselves; a pointer cursor on them says nothing new.
    const controlRoles = new Set(['button','link','textbox','searchbox','combobox','listbox','checkbox','radio','switch','slider','spinbutton','menuitem','menuitemcheckbox','menuitemradio','option','tab','treeitem']);
    // Roles without semantics of their own; outlines leave out their unnamed wrappers (snapshot-view.ts).
    const wrapperRoles = new Set(['generic','group','paragraph']);
    // 1.63 replaced the textual private renderer with JSON. Mask at source,
    // then render only the documented data fields; never fall back unmasked.
    const capture = (element: Element): FrameSnapshot => {
      const result = snapshotJSON(element);
      if (!result || !Array.isArray(result.json)) throw new Error('Password-safe JSON renderer unavailable');
      lastJson = result.json;
      const rendered = injected._lastAriaSnapshotForQuery?.info;
      // One of those the keyboard reaches (tabindex >= 0, a contenteditable
      // root, a details summary) is a control the outline must keep and mark,
      // though it has no control role or pointer cursor.
      const focusable = (ref: string): boolean => {
        const target = rendered?.get(ref)?.element as (Element & { tabIndex?: unknown; isContentEditable?: unknown }) | undefined;
        if (!target) return false;
        if (target.isContentEditable === true && target.hasAttribute('contenteditable')) return true;
        return typeof target.tabIndex === 'number' && target.tabIndex >= 0 && (target.hasAttribute('tabindex') || target.localName === 'summary');
      };
      const lines: string[] = [];
      const visit = (node: any, depth: number) => {
        const indent = '  '.repeat(depth);
        if (typeof node === 'string') { lines.push(`${indent}- text: ${JSON.stringify(node)}`); return; }
        const role = node.role || 'generic';
        let line = `${indent}- ${role}`;
        if (node.name) line += ` ${JSON.stringify(node.name)}`;
        for (const key of ['checked','disabled','expanded','selected','pressed','level','active']) if (node[key] !== undefined) line += ` [${key}=${JSON.stringify(node[key])}]`;
        if (node.ref) {
          line += ` [ref=${node.ref}]`;
          if (!controlRoles.has(role)) {
            if (node.cursor === 'pointer') line += ' [cursor=pointer]';
            else if (wrapperRoles.has(role) && focusable(node.ref)) line += ' [focusable]';
          }
        }
        if (node.box) line += ` [box=${[node.box.x,node.box.y,node.box.width,node.box.height].join(',')}]`;
        // Playwright 1.63 folds a single string child into `text` (also used
        // by top-level { role: "text", text } nodes), not `value`. This JSON
        // was produced while password getters/attributes were masked above.
        if (node.text !== undefined) line += `: ${JSON.stringify(node.text)}`;
        lines.push(line);
        for (const child of node.children || []) visit(child,depth+1);
      };
      result.json.forEach(node=>visit(node,0));
      return {text:lines.join('\n'),iframeRefs:result.iframeRefs,iframeDepths:result.iframeDepths};
    };
    const previousIndex = injected._lastAriaSnapshotForQuery;
    const named = (element: Element, name: string | undefined, exact = true) => {
      if (name === undefined) return true;
      const value = (element as Element & { _ariaRef?: { name: string } })._ariaRef?.name ?? "";
      return exact ? value === name : value.toLowerCase().includes(name.toLowerCase());
    };
    let snapshot: FrameSnapshot = { text: "", iframeRefs: [], iframeDepths: {} };
    let originalIndex = previousIndex;
    let selectedRoot = root;
    // DOM-backed refs (!734) live as long as their element stays in this
    // document: every capture adds the connected ones to Playwright's fresh
    // index, so `aria-ref=d4` resolves again, and forgets the others (they are
    // stale from now on). A numbered frame's DOM-backed refs also need its root
    // entry (shared/browser-refs.ts), which Playwright's own refs never use.
    const registry = (injected.__browserMcpDomRefs ??= { next: 0, prefix, byRef: new Map(), byElement: new WeakMap() });
    // DOM-backed refs made under another number of the frame are stale like its outline refs.
    if (registry.prefix !== prefix) Object.assign(registry, { prefix, byRef: new Map(), byElement: new WeakMap() });
    const doc = root.ownerDocument;
    const installDomRefs = () => {
      const info = injected._lastAriaSnapshotForQuery?.info;
      if (!info) return;
      for (const [ref, element] of registry.byRef) {
        if (element.isConnected && element.ownerDocument === doc) info.set(ref, { element, nameFromContentRefs: [] });
        else registry.byRef.delete(ref);
      }
      if (prefix && registry.byRef.size) info.set(`${prefix}${options.frameRoot}`, { element: doc.documentElement, nameFromContentRefs: [] });
    };
    if (!options.matchesOnly) {
      // No depth is passed to Playwright. Render and count omissions from this
      // one complete observation instead of mistaking a shallow tree for a page.
      snapshot = capture(root);
      if (snapshot && typeof (snapshot as unknown as { then?: unknown }).then === "function") {
        throw new Error("Password-safe snapshot generation must be synchronous.");
      }
      originalIndex = injected._lastAriaSnapshotForQuery;
      if (!originalIndex?.info || !originalIndex.refs) throw new Error("Password-safe snapshot index is unavailable.");
      if (options.scope) {
        const selected = injected
          .querySelectorAll(injected.parseSelector(options.scope), root.ownerDocument)
          .filter((element) => named(element, options.scopeName, options.scopeExact));
        if (selected.length !== 1) {
          installDomRefs();
          return { text: "", iframeRefs: [], iframeDepths: {}, scopeMatchCount: selected.length };
        }
        selectedRoot = selected[0]!;
        snapshot = capture(selectedRoot);
      }
    } else if (!previousIndex?.info || !previousIndex.refs || [...previousIndex.info.keys()].some((ref) => !ownRef.test(ref))) {
      // No outline was read in this document yet, or not since its frame's number changed: build
      // Playwright's ref index once, so matches get the refs a later outline shows, or else an
      // index for DOM-backed refs only.
      try {
        snapshotJSON(doc.body ?? doc.documentElement);
      } catch {
        // DOM-backed refs only.
      }
      if (!injected._lastAriaSnapshotForQuery?.info || !injected._lastAriaSnapshotForQuery.refs) injected._lastAriaSnapshotForQuery = { info: new Map(), refs: new Map() };
    }
    const index = injected._lastAriaSnapshotForQuery!;
    let active = selectedRoot.ownerDocument?.activeElement;
    if (active === selectedRoot.ownerDocument?.body || active === selectedRoot.ownerDocument?.documentElement) active = null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const priorityRefs: string[] = [];
    const inActiveBranch = (element: Element): boolean => {
      for (
        let ancestor: Element | null = element;
        ancestor;
        ancestor = ancestor.parentElement ?? (ancestor.getRootNode() as ShadowRoot).host ?? null
      ) {
        if (
          ancestor === active ||
          ancestor.matches('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], dialog[open], :popover-open')
        )
          return true;
      }
      return false;
    };
    if (!options.matchesOnly)
      for (const [ref, item] of index.info) {
        if (!injected.elementState(item.element, "visible").matches) continue;
        // Generic popovers/focusable containers may be flattened out of the ARIA
        // tree. Promote their rendered descendants, including across shadow roots.
        if (inActiveBranch(item.element)) priorityRefs.push(ref);
      }
    // DOM-backed refs (!734) of earlier reads resolve in this one too.
    installDomRefs();
    // The ARIA outline starts at body/frameset, but an unscoped locator must
    // search the Document, just like inspect. An Element query excludes that
    // element (and can exclude it from ancestor matching), losing body/html
    // selectors before the renderer can disclose their unrepresented matches.
    // Explicit scopes retain Playwright's Element-root semantics, including
    // :scope and open shadow DOM; do not widen a ref scope to the document.
    const queryRoot = !options.matchesOnly && (options.scope || options.rootIsScope) ? selectedRoot : doc;
    let found: Element[] = [];
    if (options.query) {
      if (!options.matchesOnly) found = injected.querySelectorAll(injected.parseSelector(options.query), queryRoot);
      else {
        // An action's target: a selector the page cannot parse is the caller's to correct.
        try {
          found = injected.querySelectorAll(injected.parseSelector(options.query), queryRoot);
        } catch {
          return { text: "", iframeRefs: [], iframeDepths: {}, matches: [], matchCount: 0, invalidQuery: true };
        }
      }
    }
    const eligible = found.filter(
      (element) =>
        (!options.query!.startsWith("aria-ref=") || index.refs.has(element) || registry.byElement.has(element)) &&
        named(element, options.queryName, options.exact),
    );
    const visible = eligible.filter((element) => injected.elementState(element, "visible").matches);
    const utils = injected.utils;
    if (visible.length && (typeof utils?.getAriaRole !== "function" || typeof utils.getElementAccessibleNameText !== "function"))
      throw new Error("Password-safe snapshot utility APIs are unavailable.");
    // Playwright's own states of each element the outline renders.
    const stateKeys = ["checked", "disabled", "expanded", "selected", "pressed", "level", "active"];
    const outlineStates = new Map<string, Record<string, unknown>>();
    const collect = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (typeof node.ref === "string") outlineStates.set(node.ref, Object.fromEntries(stateKeys.filter((key) => node[key] !== undefined).map((key) => [key, node[key]])));
      for (const child of node.children || []) collect(child);
    };
    if (visible.length) lastJson.forEach(collect);
    const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
    const attribute = (element: Element, name: string) => element.getAttribute(name);
    const isInput = (element: Element): element is HTMLInputElement => element instanceof HTMLInputElement;
    const fieldValue = (element: Element): string | undefined => {
      // Read through the masked getter above: a password reads "[redacted]".
      if (isInput(element)) return /^(checkbox|radio|file|button|submit|reset|image|hidden)$/i.test(readType.call(element)) ? undefined : String(element.value).slice(0, 200);
      if (element instanceof HTMLTextAreaElement) return element.value.slice(0, 200);
      if (element instanceof HTMLSelectElement) return [...element.selectedOptions].map((option) => normalize(option.label)).join(", ").slice(0, 200);
      return undefined;
    };
    const textOf = (element: Element): string => {
      let text = "";
      let previous: Element | null = null;
      const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node && text.length < 400; node = walker.nextNode()) {
        const parent = node.parentElement;
        const tag = parent?.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || parent?.checkVisibility?.() === false) continue;
        // Text of separate blocks or cells reads as separate words, as on screen.
        if (previous && parent && parent !== previous && [previous, parent].some((item) => getComputedStyle(item).display !== "inline")) text += " ";
        text += node.nodeValue ?? "";
        previous = parent;
      }
      return normalize(text).slice(0, 200);
    };
    // States of an element the outline does not render, read from the DOM.
    const domStates = (element: Element): Record<string, unknown> => {
      const states: Record<string, unknown> = {};
      if (element.matches(":disabled") || attribute(element, "aria-disabled") === "true") states.disabled = true;
      if (isInput(element) && /^(checkbox|radio)$/i.test(readType.call(element))) {
        if (element.indeterminate) states.checked = "mixed";
        else if (element.checked) states.checked = true;
      } else if (attribute(element, "aria-checked") === "true" || attribute(element, "aria-checked") === "mixed")
        states.checked = attribute(element, "aria-checked") === "mixed" ? "mixed" : true;
      if (attribute(element, "aria-expanded") === "true") states.expanded = true;
      if (attribute(element, "aria-selected") === "true" || (element instanceof HTMLOptionElement && element.selected)) states.selected = true;
      const pressed = attribute(element, "aria-pressed");
      if (pressed === "true" || pressed === "mixed") states.pressed = pressed === "mixed" ? "mixed" : true;
      const level = Number(attribute(element, "aria-level") ?? /^H([1-6])$/.exec(element.tagName)?.[1]);
      if (Number.isInteger(level) && level > 0) states.level = level;
      if (doc.activeElement === element && doc.hasFocus()) states.active = true;
      return states;
    };
    const parentOf = (node: Element): Element | null => node.parentElement ?? ((node.getRootNode() as ShadowRoot).host ?? null);
    const ancestorRefs = (element: Element): string[] => {
      const refs: string[] = [];
      for (let node = parentOf(element); node && refs.length < 8; node = parentOf(node)) {
        const ref = index.refs.get(node);
        if (ref) refs.push(ref);
      }
      return refs;
    };
    const matches: CapturedMatch[] = [];
    for (const element of visible) {
      if (matches.length >= options.maxMatches) break;
      const aria = (element as Element & { _ariaRef?: { role: string; name: string; ref: string } })._ariaRef;
      // An outline ref, also of an element the outline folded into its parent.
      let ref = index.refs.get(element) ?? (aria?.ref && index.info.get(aria.ref)?.element === element ? aria.ref : undefined);
      const outlined = !!ref && !!aria;
      if (!ref) {
        ref = registry.byElement.get(element);
        if (!ref) {
          ref = `${prefix}d${++registry.next}`;
          registry.byElement.set(element, ref);
        }
        registry.byRef.set(ref, element);
        index.info.set(ref, { element, nameFromContentRefs: [] });
      }
      const role = outlined ? aria!.role : (utils!.getAriaRole!(element) ?? "generic");
      const name = outlined ? aria!.name : normalize(utils!.getElementAccessibleNameText!(element, false) ?? "").slice(0, 1000);
      const value = fieldValue(element);
      const text = value === undefined && !(element instanceof HTMLSelectElement) ? textOf(element) : "";
      const box = element.getBoundingClientRect();
      matches.push({
        ref,
        role,
        name,
        ...(value !== undefined ? { value } : {}),
        ...(text && text.replace(/\s/g, "") !== name.replace(/\s/g, "") ? { text } : {}),
        states: (outlineStates.get(ref) ?? domStates(element)) as CapturedMatch["states"],
        box: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
        ...(options.matchesOnly ? {} : { ancestors: ancestorRefs(element) }),
      });
    }
    // New DOM-backed refs of a numbered frame resolve through its root entry.
    installDomRefs();
    if (!options.matchesOnly) {
      // A scoped observation must not invalidate other refs generated in the
      // same document capture. All entries still refer to the original elements.
      for (const [ref, item] of originalIndex!.info) if (!index.info.has(ref)) index.info.set(ref, item);
      for (const [ref, item] of previousIndex?.info ?? []) {
        if (
          !index.info.has(ref) &&
          ownRef.test(ref) &&
          item.element.isConnected &&
          (item.element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref === ref
        )
          index.info.set(ref, item);
      }
    }
    return {
      ...snapshot,
      priorityRefs,
      matches,
      matchCount: visible.length,
      ...(eligible.length > visible.length ? { hiddenMatchCount: eligible.length - visible.length } : {}),
      ...(options.scope && !options.matchesOnly ? { scopeMatchCount: 1 } : {}),
      // Read in this world, where page scripts cannot redefine the getters (!835).
      ...(options.boxes || options.query ? { viewport: { width: window.innerWidth, height: window.innerHeight } } : {}),
    };
  } finally {
    Object.defineProperty(Element.prototype, "getAttribute", attributeDescriptor);
    Object.defineProperty(HTMLInputElement.prototype, "value", valueDescriptor);
  }
}

function validateSnapshot(value: unknown): asserts value is FrameSnapshot {
  const snapshot = value as FrameSnapshot | null;
  const box = (item: CapturedMatch["box"] | undefined) => !!item && [item.x, item.y, item.width, item.height].every((n) => typeof n === "number" && Number.isFinite(n));
  if (
    !snapshot ||
    typeof snapshot.text !== "string" ||
    !Array.isArray(snapshot.iframeRefs) ||
    !snapshot.iframeDepths ||
    typeof snapshot.iframeDepths !== "object" ||
    snapshot.iframeRefs.some((ref) => typeof ref !== "string" || !/^(f\d+)?e\d+$/.test(ref)) ||
    Object.entries(snapshot.iframeDepths).some(([ref, depth]) => !/^(f\d+)?e\d+$/.test(ref) || !Number.isInteger(depth) || depth < 0) ||
    (snapshot.matches !== undefined &&
      (!Array.isArray(snapshot.matches) ||
        snapshot.matches.some(
          (match) =>
            !match ||
            typeof match.ref !== "string" ||
            !REF_PATTERN.test(match.ref) ||
            typeof match.role !== "string" ||
            typeof match.name !== "string" ||
            !match.states ||
            typeof match.states !== "object" ||
            !box(match.box) ||
            (match.ancestors !== undefined && (!Array.isArray(match.ancestors) || match.ancestors.some((ref) => typeof ref !== "string"))),
        ))) ||
    (snapshot.viewport !== undefined && (!Number.isFinite(snapshot.viewport?.width) || !Number.isFinite(snapshot.viewport?.height)))
  ) {
    throw new Error(UNAVAILABLE);
  }
}

/** The pinned Playwright's in-process server frame of the page's main frame. */
function serverMainFrame(page: Page): ServerFrame {
  let frame: unknown;
  try {
    if (requirePlaywright("playwright-core/package.json").version !== SUPPORTED_PLAYWRIGHT_VERSION) throw new Error(UNAVAILABLE);
    const connection = (page as unknown as { _connection?: { toImpl?: (value: unknown) => unknown } })._connection;
    if (typeof connection?.toImpl !== "function") throw new Error(UNAVAILABLE);
    frame = connection.toImpl(page.mainFrame());
  } catch {
    throw new Error(UNAVAILABLE);
  }
  if (!isServerFrame(frame)) throw new Error(UNAVAILABLE);
  return frame;
}

/** Playwright refuses a numbered ref whose frame no longer exists: it is stale. */
export const isGoneFrameRef = (error: unknown) => /Invalid frame in aria-ref selector/.test(error instanceof Error ? error.message : String(error));

/** A server frame's current sequence number, when this Playwright exposes one. */
const frameSeq = (frame: ServerFrame): number | undefined => (typeof frame.seq === "number" && Number.isSafeInteger(frame.seq) ? frame.seq : undefined);

/**
 * Playwright 1.62.1 has no public snapshot redaction hook. This deliberately narrow
 * adapter uses its in-process server Frame and the same utility-world selector,
 * ref generation, and iframe stitching as ariaSnapshotForFrame in coreBundle.js.
 * The exact version and private API shapes are checked; failure never falls back
 * to page.ariaSnapshot(), which exposes password values in this pinned version.
 */
export async function passwordSafeAriaSnapshot(page: Page, options: PasswordSafeSnapshotOptions = {}): Promise<SnapshotDocument> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Password-safe snapshots require a finite positive timeout.");
  // A document just restored from the back/forward cache: its frames first (!794).
  await settleRestoredFrames(page);
  const frame = serverMainFrame(page);

  const deadline = Date.now() + timeout;
  const renderOptions: RenderOptions = {
    mode: "ai",
    boxes: options.boxes,
    scope: options.scope,
    scopeName: options.scopeName,
    scopeExact: options.scopeExact,
    query: options.query,
    queryName: options.queryName,
    exact: options.exact,
    maxMatches: MAX_MATCH_DETAILS,
    frameRoot: DOM_REF_FRAME_ROOT,
    mainFrameSeq: frameSeq(frame),
  };
  const document: SnapshotDocument = { text: "", priorityRefs: [], matches: [], matchCount: 0, frames: [], unavailableFrames: [] };
  const timeoutError = () => new Error(`Timeout ${timeout}ms exceeded building a password-safe browser snapshot.`);
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const prefix = (options.frames ?? []).map((selector) => `${selector} >> internal:control=enter-frame >> `).join("");
  // Strict frame selection refuses multiple matching iframe elements. The
  // scoped selector itself is resolved and counted in the protected callback.
  const refScope = options.scope?.startsWith("aria-ref=") ? options.scope : undefined;
  // Boxes are in the page's viewport (!835): a frame's lines and matches are moved by where its
  // iframes draw it, measured only for reads that show boxes (outline boxes, query matches).
  const geometry = !!(options.boxes || options.query);
  document.framesWithoutBoxes = [];
  const withoutBoxes = (framePath: string[], reason: FrameWithoutBoxes["reason"]): Placement => {
    document.framesWithoutBoxes!.push({ framePath, reason });
    return null;
  };
  /** Where the frame of an iframe of `parentFrame` (placed at `parent`) is on the page; never rejects. */
  const iframePlacement = async (parentFrame: ServerFrame, selector: string, parent: Placement, framePath: string[]): Promise<Placement> => {
    if (!parent) return null;
    let measured: unknown;
    try {
      measured = (await bounded(parentFrame.selectors.callOnSelector(selector, { strict: true }, iframeGeometryInUtilityWorld, null)))?.result;
    } catch {
      measured = undefined;
    }
    if (measured === "transformed") return withoutBoxes(framePath, "transformed");
    if (!isGeometry(measured)) return withoutBoxes(framePath, "unknown");
    // A parent that was not captured (an outer frame of `frames`) is checked here.
    if (!drawnAtScale(parent, measured.parentViewport)) return withoutBoxes(framePath, "transformed");
    return { x: parent.x + measured.x, y: parent.y + measured.y, width: measured.width, height: measured.height };
  };
  /** The frame `frames` selects: through each selected iframe, outermost first. */
  const selectedPlacement = async (): Promise<Placement> => {
    const frames = options.frames!;
    let placement: Placement = PAGE;
    for (let index = 0; placement && index < frames.length; index++) {
      const into = frames.slice(0, index).map((selector) => `${selector} >> internal:control=enter-frame >> `).join("");
      placement = await iframePlacement(frame, `${into}${frames[index]}`, placement, []);
    }
    return placement;
  };
  /** A ref scope's frame, known only from its capture: through the iframe element of each ancestor. */
  const scopePlacement = async (scopeFrame: ServerFrame): Promise<Placement> => {
    let x = 0,
      y = 0,
      size: { width: number; height: number } | undefined,
      // The viewport of the frame whose iframe is measured next.
      inner: { width: number; height: number } | undefined;
    try {
      for (let current = scopeFrame; current !== frame; ) {
        const parent = current.parentFrame?.();
        if (!parent || typeof current.frameElement !== "function") return withoutBoxes([], "unknown");
        const element = await bounded(current.frameElement(FRAME_ELEMENT_PROGRESS));
        let measured: unknown;
        try {
          if (typeof element?.evaluateInUtility === "function") measured = await bounded(element.evaluateInUtility(iframeGeometryInUtilityWorld, null));
        } finally {
          element?.dispose?.();
        }
        if (measured === "transformed") return withoutBoxes([], "transformed");
        if (!isGeometry(measured)) return withoutBoxes([], "unknown");
        if (inner && !drawnAtScale(measured, inner)) return withoutBoxes([], "transformed");
        inner = measured.parentViewport;
        x += measured.x;
        y += measured.y;
        size ??= { width: measured.width, height: measured.height };
        current = parent;
      }
    } catch {
      return withoutBoxes([], "unknown");
    }
    return size ? { x, y, ...size } : PAGE;
  };
  const captureFrame = async (
    currentFrame: ServerFrame,
    selector: string,
    frameOptions: RenderOptions,
    isMainFrame = false,
    framePath: string[] = [],
    placing?: Placement | Promise<Placement>,
  ): Promise<string[]> => {
    if (!isServerFrame(currentFrame)) throw new Error(UNAVAILABLE);
    if (Date.now() >= deadline) throw timeoutError();
    let captured: Captured<FrameSnapshot>;
    try {
      captured = await bounded(currentFrame.selectors.callOnSelector(selector, { strict: true }, captureInUtilityWorld, frameOptions));
    } catch (error) {
      // A ref scope whose frame is gone is a scope that is no longer there.
      if (!isMainFrame || !options.scope?.startsWith("aria-ref=") || !isGoneFrameRef(error)) throw error;
      captured = null;
    }
    // Measured while the frame was captured (never rejects).
    let placement = await placing;
    if (!captured) {
      // The main document may not have a body yet. A child frame that disappeared
      // between its parent outline and capture contributes no stale content.
      if (!isMainFrame) {
        document.unavailableFrames.push(framePath.at(-1)!);
        // It has no elements, so none without boxes.
        document.framesWithoutBoxes = document.framesWithoutBoxes!.filter((item) => item.framePath.join(" ") !== framePath.join(" "));
        return [];
      }
      if (options.scope?.startsWith("aria-ref=")) {
        document.scopeMatchCount = 0;
        return [];
      }
      if (options.frames?.length)
        throw new Error("Snapshot frame selection failed. Each frames selector must match exactly one iframe with a loaded document.");
      await bounded(new Promise<void>((resolve) => setTimeout(resolve, 50)));
      return captureFrame(currentFrame, selector, frameOptions, true, framePath, placement);
    }
    if (captured.info?.world !== "utility" || !isServerFrame(captured.frame)) throw new Error(UNAVAILABLE);
    validateSnapshot(captured.result);
    const snapshot = captured.result;
    // A ref scope's frame is known only from its capture.
    if (placement === PAGE && isMainFrame && refScope && captured.frame !== frame) placement = await scopePlacement(captured.frame);
    if (placement && snapshot.viewport && !drawnAtScale(placement, snapshot.viewport)) placement = withoutBoxes(framePath, "transformed");
    const unchanged = placement === undefined || placement === PAGE;
    document.priorityRefs.push(...(snapshot.priorityRefs ?? []));
    for (const { box, ...match } of snapshot.matches ?? []) {
      const page = unchanged ? box : placement ? { ...box, x: Math.round(box.x + placement.x), y: Math.round(box.y + placement.y) } : undefined;
      document.matches.push({ ...match, ...(page ? { box: page } : {}), framePath });
    }
    document.matchCount += snapshot.matchCount ?? 0;
    if (snapshot.scopeMatchCount !== undefined) document.scopeMatchCount = snapshot.scopeMatchCount;
    const renderedRefs = snapshot.iframeRefs.filter((ref) => Object.hasOwn(snapshot.iframeDepths, ref));
    const children = new Map<string, string[]>();
    await Promise.all(
      renderedRefs.map(async (ref) => {
        const childPath = [...framePath, ref];
        document.frames.push({ ref, path: childPath });
        children.set(
          ref,
          await captureFrame(
            captured.frame,
            `aria-ref=${ref} >> internal:control=enter-frame >> body,frameset`,
            {
              ...frameOptions,
              scope: undefined,
              scopeName: undefined,
              rootIsScope: false,
            },
            false,
            childPath,
            placement === undefined ? undefined : iframePlacement(captured.frame, `aria-ref=${ref}`, placement, childPath),
          ),
        );
      }),
    );
    const lines: string[] = [];
    for (const rendered of snapshot.text.split("\n")) {
      // Boxes in the page's viewport (!835): this frame's own lines; its frames' are moved already.
      const line = frameOptions.boxes && !unchanged ? moveLineBox(rendered, placement ?? null) : rendered;
      const { role, ref } = snapshotLine(line);
      const child = role === "iframe" && ref ? children.get(ref) : undefined;
      lines.push(child?.length ? `${line}:` : line);
      if (child) {
        const indent = line.length - line.trimStart().length;
        lines.push(...child.map((childLine) => `${" ".repeat(indent + 2)}${childLine}`));
      }
    }
    return lines;
  };

  document.text = (
    await captureFrame(
      frame,
      refScope ?? `${prefix}body,frameset`,
      refScope ? { ...renderOptions, scope: undefined, rootIsScope: true } : renderOptions,
      true,
      [],
      !geometry ? undefined : options.frames?.length ? await selectedPlacement() : PAGE,
    )
  ).join("\n");
  return document;
}

export type MatchesDocument = { matches: CapturedMatch[]; matchCount: number; hiddenMatchCount: number; invalidQuery: boolean };

/**
 * The visible matches of a Playwright selector in the main document, with refs,
 * roles, names, states and boxes, read in the same masked utility world as
 * outlines but without capturing one (action targets, !734). A match the
 * latest outline gave a ref keeps it; any other gets a DOM-backed ref.
 */
export async function passwordSafeMatches(page: Page, query: string, options: { timeout?: number; maxMatches?: number } = {}): Promise<MatchesDocument> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const frame = serverMainFrame(page);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const captured = await Promise.race([
    frame.selectors.callOnSelector(":root", { strict: true }, captureInUtilityWorld, {
      mode: "ai",
      query,
      matchesOnly: true,
      maxMatches: options.maxMatches ?? MAX_MATCH_DETAILS,
      frameRoot: DOM_REF_FRAME_ROOT,
      mainFrameSeq: frameSeq(frame),
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout ${timeout}ms exceeded resolving a target.`)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
  // A document without a root element yet has nothing to match.
  if (!captured) return { matches: [], matchCount: 0, hiddenMatchCount: 0, invalidQuery: false };
  if (captured.info?.world !== "utility") throw new Error(UNAVAILABLE);
  validateSnapshot(captured.result);
  const result = captured.result;
  return { matches: result.matches ?? [], matchCount: result.matchCount ?? 0, hiddenMatchCount: result.hiddenMatchCount ?? 0, invalidQuery: !!result.invalidQuery };
}
