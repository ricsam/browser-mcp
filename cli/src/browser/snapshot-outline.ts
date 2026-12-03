import { createHash } from "node:crypto";
import type { SnapshotInput } from "./snapshot-input";
import { MAX_MATCH_DETAILS, type DocumentMatch, type SnapshotDocument } from "./password-safe-snapshot";
import { snapshotLine } from "./snapshot-line";
import { outlineView } from "./snapshot-view";

type Node = { line: string; key: string; ref?: string; children: Node[]; parent?: Node; framePath: string[] };
function outline(document: SnapshotDocument) {
  const roots: Node[] = [],
    stack: { indent: number; node: Node }[] = [],
    refs = new Map<string, Node>();
  const frames = new Map(document.frames.map((frame) => [frame.ref, frame.path]));
  for (const line of document.text.split("\n").filter(Boolean)) {
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1)?.node;
    // A real ref is a trailing key attribute, never content inside a name/value.
    const { key, ref } = snapshotLine(line);
    const node: Node = {
      line: line.trimStart(),
      key,
      ref,
      children: [],
      parent,
      framePath: parent?.ref && frames.has(parent.ref) ? frames.get(parent.ref)! : (parent?.framePath ?? []),
    };
    (parent?.children ?? roots).push(node);
    if (ref) refs.set(ref, node);
    stack.push({ indent, node });
  }
  return { roots, refs };
}

const MATCH_STATES = ["checked", "disabled", "expanded", "selected", "pressed", "level", "active"] as const;
/** The row of a match the outline does not show, in the shape of an outline row's key (!734); a box only when boxes were asked for, as on outline rows. */
function matchKey(match: DocumentMatch, boxes: boolean): string {
  let key = match.role + (match.name ? ` ${JSON.stringify(match.name)}` : "");
  for (const state of MATCH_STATES) if (match.states[state] !== undefined) key += ` [${state}=${JSON.stringify(match.states[state])}]`;
  return `${key} [ref=${match.ref}]${boxes && match.box ? ` [box=${[match.box.x, match.box.y, match.box.width, match.box.height].join(",")}]` : ""}`;
}
/** A query match as results report it (page data); its box is in the page's viewport, and absent in a frame without boxes (!835). */
const publicMatch = (match: DocumentMatch, inOutline: boolean, framePath: string[]) => ({
  ref: match.ref,
  role: match.role,
  name: match.name,
  ...(match.value !== undefined ? { value: match.value } : {}),
  ...(match.text ? { text: match.text } : {}),
  states: match.states,
  ...(match.box ? { box: match.box } : {}),
  inOutline,
  ...(framePath.length ? { framePath } : {}),
});

/** Output budgets operate on a single full, password-safe observation. Active
 * branches are moved, never copied, so a ref appears once with one state. */
export function renderSnapshot(document: SnapshotDocument, input: SnapshotInput) {
  const { roots, refs } = outline(document);
  const canonicalTarget = (target: SnapshotInput["scope"]) =>
    target && Object.fromEntries(Object.entries({ exact: true, ...target }).sort(([a], [b]) => a.localeCompare(b)));
  const snapshotId = createHash("sha256")
    .update(
      JSON.stringify({
        text: document.text,
        scope: canonicalTarget(input.scope),
        query: canonicalTarget(input.query),
        frames: input.frames,
        matches: document.matches.map((match) => match.ref).sort(),
        matchCount: document.matchCount,
        unavailable: document.unavailableFrames.slice().sort(),
      }),
    )
    .digest("hex");
  const targetScope = input.query ? "matches" : input.scope || input.frames.length ? "subtree" : "document";
  const failure =
    document.scopeMatchCount !== undefined && document.scopeMatchCount !== 1
      ? {
          code: document.scopeMatchCount ? "ambiguous_snapshot_scope" : "snapshot_scope_not_found",
          error: `Scope matched ${document.scopeMatchCount} elements. Use query to inspect matches, then choose a unique scope/ref.`,
          scopeMatchCount: document.scopeMatchCount,
        }
      : input.snapshotId && input.snapshotId !== snapshotId
        ? { code: "snapshot_changed", error: "The observation changed. Restart the search at offset 0; old offsets are not reused." }
        : undefined;
  // Echo the normalized query as well as the scope: zero search matches are not
  // evidence that a document (including a Chrome internal page) is unreadable.
  // The view is echoed too, so a filter a client dropped cannot pass for one applied.
  const context = { frameContext: input.frames, scope: input.scope ?? null, query: input.query ?? null, interactive: input.interactive };
  if (failure) return { ...failure, ...context, text: "", complete: false, truncated: false, snapshotId };

  // Every described match in source order (!734): the outline's rows in its
  // order, independent of concurrently captured child frame timing, each
  // followed by the matches the outline does not show whose nearest shown
  // ancestor it is. A child frame's others follow its iframe's row.
  const described = new Map(document.matches.map((match) => [match.ref, match]));
  const placed = new Map<string, DocumentMatch[]>();
  const leading: DocumentMatch[] = [];
  for (const match of document.matches) {
    if (refs.has(match.ref)) continue;
    const anchor = match.ancestors?.find((ref) => refs.has(ref)) ?? match.framePath.at(-1);
    if (anchor) placed.set(anchor, [...(placed.get(anchor) ?? []), match]);
    else leading.push(match);
  }
  const allMatches: { match: DocumentMatch; node?: Node }[] = leading.map((match) => ({ match }));
  for (const node of refs.values()) {
    const match = described.get(node.ref!);
    if (match) allMatches.push({ match, node });
    for (const other of placed.get(node.ref!) ?? []) allMatches.push({ match: other });
    placed.delete(node.ref!);
  }
  for (const rest of placed.values()) allMatches.push(...rest.map((match) => ({ match })));
  const priorities = new Set(document.priorityRefs);
  const priorityNodes = [...refs.values()].filter((node) => node.ref && priorities.has(node.ref));
  const hasPriorityAncestor = (node: Node) => {
    for (let parent = node.parent; parent; parent = parent.parent) if (parent.ref && priorities.has(parent.ref)) return true;
    return false;
  };
  const promoted = new Set(priorityNodes.filter((node) => !hasPriorityAncestor(node)));
  const lines: string[] = [],
    planned: string[] = [],
    selected = new Set<Node>();
  let depthOmitted = 0,
    characterLimited = false,
    returnedMatches = 0;
  const returned: ReturnType<typeof publicMatch>[] = [];
  let length = 0;
  // Outlines leave out wrapper lines (and, interactive, everything but controls
  // and their context); their shown descendants take their place and depth.
  // Query rows are not a view: every node in the tree can match.
  const shown = outlineView(roots, input.interactive, !!input.scope);
  const count = (node: Node): number =>
    selected.has(node) ? 0 : (shown(node) ? 1 : 0) + node.children.reduce((sum, child) => sum + count(child), 0);
  const emit = (line: string) => {
    if (characterLimited) return false;
    const size = line.length + (lines.length ? 1 : 0);
    if (length + size > input.maxChars) {
      characterLimited = true;
      return false;
    }
    lines.push(line);
    length += size;
    return true;
  };
  const visit = (node: Node, depth: number, limit: number | undefined, relocated: boolean): void => {
    if (selected.has(node) || (!relocated && promoted.has(node))) return;
    const visible = shown(node);
    if (visible && limit !== undefined && depth > limit) {
      depthOmitted += count(node);
      return;
    }
    // One space per level: indentation was a fifth of a typical outline.
    if (visible) planned.push(`${" ".repeat(depth)}${node.line}`);
    selected.add(node);
    for (const child of node.children) visit(child, visible ? depth + 1 : depth, limit, relocated);
  };
  if (input.query) {
    for (const { match, node } of allMatches.slice(input.offset, input.offset + input.limit)) {
      // Search returns compact match rows. Read the chosen ref as scope for its
      // full subtree; parent matches do not consume nested match pagination.
      const framePath = node?.framePath ?? match.framePath;
      const frame = framePath.length ? ` [frame-path=${framePath.join("/")}]` : "";
      // Omit inline values as well as descendants: a long textbox value must
      // not prevent discovering its ref. Scope the match to inspect its value.
      const row = (node ? node.key : matchKey(match, input.boxes)) + frame;
      const escaped = `'${row.replaceAll("'", "''")}'`;
      if (!emit(`- ${escaped}`)) break;
      returned.push(publicMatch(match, !!node, framePath));
      returnedMatches++;
    }
  } else {
    for (const node of promoted) {
      if (node.framePath.length) planned.push(`# Active frame: ${node.framePath.join(" / ")}`);
      visit(node, 0, undefined, true);
    }
    for (const node of roots) visit(node, 0, input.depth, false);
    for (const line of planned) if (!emit(line)) break;
  }
  // Matches past the per-frame detail limit are counted but have no ref.
  const unrepresentedMatches = Math.max(0, document.matchCount - allMatches.length);
  const nextOffset = input.query && input.offset + returnedMatches < allMatches.length ? input.offset + returnedMatches : null;
  const complete =
    !depthOmitted &&
    !characterLimited &&
    !document.unavailableFrames.length &&
    (!input.query || (!unrepresentedMatches && nextOffset === null && input.offset === 0));
  const notes: string[] = [];
  if (input.query && document.matchCount === 0)
    notes.push("No visible elements matched the supplied query. This is a search result, not a document outline; omit query to read the outline, or correct the intended locator.");
  if (depthOmitted)
    notes.push(`${depthOmitted} outline lines omitted by depth ${input.depth}. Read a scope/ref, search with query, or omit depth.`);
  if (characterLimited)
    notes.push(
      `Output limited to ${input.maxChars} characters. Read a scope/ref, search with query${input.interactive ? "" : ", list only controls with interactive: true"} or raise maxChars; scrolling does not recover clipped whole-document content.`,
    );
  if (!input.query && input.interactive && !lines.length && !characterLimited && !depthOmitted)
    notes.push("No controls in this outline. Omit interactive to read its text.");
  if (document.unavailableFrames.length)
    notes.push(
      document.restoredFromCache
        ? "This page was restored from the back/forward cache, and some of its frames cannot be read until it loads again: browser_history reload loads it afresh, without the state it kept."
        : "Some frames disappeared or were unavailable during capture; refresh before treating the observation as complete.",
    );
  if (unrepresentedMatches)
    notes.push(`${unrepresentedMatches} visible matching elements have no ref: one frame had more than ${MAX_MATCH_DETAILS} matches. Narrow the query or scope it.`);
  // Boxes are in the page's viewport; a frame whose position is no shift of the page's has none (!835):
  // every such frame for a read with boxes, those holding a match without a box for a search.
  const boxless = document.framesWithoutBoxes ?? [];
  const framesWithoutBoxes = input.boxes
    ? boxless
    : input.query
      ? boxless.filter((frame) => document.matches.some((match) => !match.box && frame.framePath.every((ref, index) => match.framePath[index] === ref)))
      : [];
  if (framesWithoutBoxes.length)
    notes.push(
      "Elements of frames that the page transforms, scales or zooms, or whose iframe could not be measured, have no boxes (completeness.framesWithoutBoxes; an empty framePath is the frame this read started in): their place in the page's viewport is unknown. Click them by ref.",
    );
  if (returned.some((match) => !match.inOutline))
    notes.push("Matches with inOutline false are not shown in the outline (such as a text span inside a table cell), but their refs work with every ref-taking tool. A DOM-backed ref (d12, f1d3) becomes stale once its element leaves the page or its frame navigates.");
  if (nextOffset !== null)
    notes.push(`Continue query with offset ${nextOffset} and this snapshotId. A changed observation requires restarting the search.`);
  return {
    text: lines.join("\n"),
    snapshotId,
    complete,
    ...context,
    truncated: depthOmitted > 0 || characterLimited || nextOffset !== null,
    completeness: {
      scope: targetScope,
      depthLimit: input.depth ?? null,
      depthOmittedLines: depthOmitted,
      characterLimited,
      unavailableFrames: document.unavailableFrames,
      ...(input.query ? { unrepresentedMatches } : {}),
      ...(framesWithoutBoxes.length ? { framesWithoutBoxes } : {}),
    },
    ...(input.query ? { matchCount: document.matchCount, returnedMatches, offset: input.offset, nextOffset, matches: returned } : {}),
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}
