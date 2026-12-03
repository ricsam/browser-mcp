import type { Page } from "playwright-core";
import { REF_PATTERN, refSelector } from "../../../shared/browser-refs";

export type SnapshotTarget = {
  ref?: string;
  selector?: string;
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  testId?: string;
  exact?: boolean;
};
export type SnapshotInput = {
  depth?: number;
  maxChars: number;
  scope?: SnapshotTarget;
  query?: SnapshotTarget;
  frames: string[];
  offset: number;
  limit: number;
  snapshotId?: string;
  /** Only controls and the headings and labelled containers around them. */
  interactive: boolean;
  /** Add [box=x,y,width,height] to each line. */
  boxes: boolean;
};

/** Default outline budget: a compact outline of a typical application page fits. */
export const DEFAULT_OUTLINE_MAX_CHARS = 15_000;

function target(value: unknown, field: string): SnapshotTarget | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be a locator object.`);
  const result = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null)) as SnapshotTarget;
  const keys = ["ref", "selector", "role", "name", "text", "label", "placeholder", "testId"] as const;
  for (const [key, item] of Object.entries(result)) {
    if (key === "exact") {
      if (typeof item !== "boolean") throw new Error(`${field}.exact must be a boolean.`);
    } else if (!keys.includes(key as (typeof keys)[number]) || typeof item !== "string" || !item.trim() || item.length > 2000) {
      throw new Error(`${field} contains an invalid locator field.`);
    }
  }
  const strategies = keys.filter((key) => result[key] !== undefined && !(key === "name" && result.role));
  if (strategies.length !== 1)
    throw new Error(`${field} requires one of ref, selector, role (with optional name), name, text, label, placeholder or testId.`);
  if (result.ref && !REF_PATTERN.test(result.ref)) throw new Error(`${field}.ref must be a browser snapshot ref.`);
  if (result.role && !/^[a-z]+$/.test(result.role)) throw new Error(`${field}.role must be an ARIA role.`);
  return result;
}

/**
 * An action's `target` (!734): browser_wait_for's locator grammar (name requires
 * role), resolved to exactly one visible element of the main document when the
 * action runs.
 */
export function parseActionTarget(value: unknown): SnapshotTarget {
  const result = target(value, "target");
  if (!result) throw new Error("target must be a locator object.");
  if (result.name && !result.role)
    throw new Error('target.name requires role: use {"role":"button","name":"Save"}, or one of text, label, placeholder, testId, selector or ref.');
  return result;
}

export function parseSnapshotInput(input: Readonly<Record<string, unknown>>): SnapshotInput {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = input[key] ?? fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
      throw new Error(`read_page ${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const scope = target(input.scope, "scope"),
    query = target(input.query, "query");
  const frames = input.frames ?? [];
  if (!Array.isArray(frames) || frames.length > 10 || frames.some((item) => typeof item !== "string" || !item.trim() || item.length > 2000))
    throw new Error("read_page frames must contain at most ten iframe selectors, outermost first.");
  if (frames.some((selector) => selector.includes("internal:control=enter-frame")))
    throw new Error("Provide separate frames selectors, outermost first, instead of embedded frame traversal.");
  if (scope?.ref && frames.length) throw new Error("A scope ref already identifies its frame; omit frames when scoping by ref.");
  const offset = integer("offset", 0, 0, 1_000_000);
  if (!query && (input.offset != null || input.limit != null || input.snapshotId != null))
    throw new Error("read_page offset, limit and snapshotId require query.");
  if (input.snapshotId != null && (typeof input.snapshotId !== "string" || !/^[a-f0-9]{64}$/.test(input.snapshotId)))
    throw new Error("read_page snapshotId must be the hash returned by the previous search.");
  if (offset > 0 && !input.snapshotId)
    throw new Error("Continuing a search requires its snapshotId, so changed pages cannot silently skip matches.");
  for (const key of ["interactive", "boxes"])
    if (input[key] != null && typeof input[key] !== "boolean") throw new Error(`read_page ${key} must be a boolean.`);
  // filter: "interactive" is an alias other browser tools taught agents; it must
  // never come back as an unfiltered outline.
  if (input.filter != null && input.filter !== "interactive" && input.filter !== "all")
    throw new Error('read_page filter must be "interactive" (the same as interactive: true) or "all".');
  if (input.filter != null && input.interactive != null && (input.filter === "interactive") !== input.interactive)
    throw new Error("read_page filter and interactive disagree; pass only interactive.");
  const interactive = input.interactive === true || input.filter === "interactive";
  if (interactive && query) throw new Error("read_page interactive filters an outline; omit it when searching with query.");
  return {
    scope,
    query,
    frames,
    offset,
    limit: integer("limit", 20, 1, 100),
    maxChars: integer("maxChars", DEFAULT_OUTLINE_MAX_CHARS, 1000, 200_000),
    ...(input.depth == null ? {} : { depth: integer("depth", 50, 1, 50) }),
    ...(input.snapshotId ? { snapshotId: input.snapshotId as string } : {}),
    interactive,
    boxes: input.boxes === true,
  };
}

/** Shared, escaped selectors for masked snapshots and value-free state probes.
 * The pinned adapter also checks the private locator selector shape. */
export function snapshotSelector(page: Page, target?: SnapshotTarget, includeHidden = false): string | undefined {
  if (!target) return undefined;
  const exact = target.exact ?? true;
  const locator = target.ref
    ? page.locator(refSelector(target.ref))
    : target.selector
      ? page.locator(target.selector)
      : target.role
        ? page.getByRole(target.role as Parameters<Page["getByRole"]>[0], { name: target.name, exact, includeHidden })
        : target.text
          ? page.getByText(target.text, { exact })
          : target.label
            ? page.getByLabel(target.label, { exact })
            : target.placeholder
              ? page.getByPlaceholder(target.placeholder, { exact })
              : target.testId
                ? page.getByTestId(target.testId)
                : page.locator("*");
  const selector = (locator as unknown as { _selector?: unknown })._selector;
  if (typeof selector !== "string") throw new Error("Snapshot locator API unavailable; update r5d-browser.");
  if (selector.includes("internal:control=enter-frame")) throw new Error("Use frames to select iframe context explicitly.");
  return selector;
}
