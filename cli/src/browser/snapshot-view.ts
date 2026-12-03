import { snapshotLineParts, type SnapshotLineParts } from "./snapshot-line";

/** The part of an outline node the views need (snapshot-outline.ts builds the tree). */
export type ViewNode = { line: string; children: ViewNode[]; parent?: ViewNode };

/** Roles that are controls by themselves. */
const CONTROL_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "slider", "spinbutton",
  "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "treeitem",
]);
/** Unnamed nodes of these roles only wrap their children (a paragraph only around one child). */
const WRAPPER_ROLES = new Set(["generic", "group", "paragraph"]);
/** Containers the interactive view keeps around the controls they hold, named or not. */
const CONTAINER_ROLES = new Set([
  "dialog", "alertdialog", "menu", "menubar", "tablist", "toolbar", "tree", "treegrid", "grid", "table", "row", "form",
  "navigation", "banner", "main", "contentinfo", "complementary", "search", "region", "radiogroup", "tabpanel", "iframe",
]);
/** Cells of a row that holds a control: they say which record the control acts on. */
const CELL_ROLES = new Set(["cell", "gridcell", "rowheader", "columnheader"]);

const parts = new WeakMap<ViewNode, SnapshotLineParts>();
const partsOf = (node: ViewNode): SnapshotLineParts => {
  let value = parts.get(node);
  if (!value) parts.set(node, (value = snapshotLineParts(node.line)));
  return value;
};

/** A leaf that shows and offers nothing: no name, text, ref, state or hint (a box alone is no content). */
function isEmpty(node: ViewNode): boolean {
  const value = partsOf(node);
  return (
    !node.children.length &&
    value.name === undefined &&
    value.text === undefined &&
    value.attributes.every((attribute) => attribute.startsWith("box="))
  );
}

/** An unnamed generic or group, or a paragraph around at most one child, with no text, state
 * or hint (`cursor=pointer`, `focusable`). `active` does not count: focus moving onto the page
 * body and away must not shift every line below it (post-action summaries diff lines), and the
 * focused element's branch is listed first anyway. */
function isWrapper(node: ViewNode): boolean {
  const value = partsOf(node);
  return (
    WRAPPER_ROLES.has(value.role) &&
    value.name === undefined &&
    value.text === undefined &&
    value.attributes.every((attribute) => /^(ref|box|active)=/.test(attribute)) &&
    (value.role !== "paragraph" || node.children.length <= 1)
  );
}

/** Buttons, links, fields, options, menu items, tabs, and anything marked [cursor=pointer] or [focusable]. */
function isControl(node: ViewNode): boolean {
  const value = partsOf(node);
  return (
    !isEmpty(node) &&
    (CONTROL_ROLES.has(value.role) || value.attributes.includes("cursor=pointer") || value.attributes.includes("focusable"))
  );
}

/** Which lines an outline renders; the children of a line left out take its place and depth.
 * Every outline leaves out wrappers and empty leaves. The interactive view keeps only controls
 * (with what a combobox shows), headings and alerts (with their text), the containers holding
 * controls that are named or are landmarks, dialogs, menus, tab lists, toolbars, tables, rows or
 * frames, and the labelled cells of such rows. `roots` keep their line: the element a scoped read
 * asked for. */
export function outlineView(roots: readonly ViewNode[], interactive: boolean, keepRoots = false): (node: ViewNode) => boolean {
  const rootSet = new Set(keepRoots ? roots : []);
  if (!interactive) return (node) => rootSet.has(node) || !(isWrapper(node) || isEmpty(node));
  const holdsControl = new Set<ViewNode>(),
    content = new Set<ViewNode>();
  const mark = (node: ViewNode, inContent: boolean): boolean => {
    if (inContent) content.add(node);
    const role = partsOf(node).role;
    const childContent = inContent || role === "combobox" || role === "alert";
    let holds = false;
    for (const child of node.children) if (mark(child, childContent) || isControl(child)) holds = true;
    if (holds) holdsControl.add(node);
    return holds;
  };
  for (const root of roots) mark(root, false);
  return (node) => {
    if (rootSet.has(node) || isControl(node)) return true;
    if (isWrapper(node) || isEmpty(node)) return false;
    const value = partsOf(node);
    if (content.has(node) || value.role === "heading" || value.role === "alert") return true;
    if (holdsControl.has(node) && (value.name !== undefined || CONTAINER_ROLES.has(value.role))) return true;
    return (
      CELL_ROLES.has(value.role) &&
      (value.name !== undefined || value.text !== undefined) &&
      !!node.parent &&
      partsOf(node.parent).role === "row" &&
      holdsControl.has(node.parent)
    );
  };
}
