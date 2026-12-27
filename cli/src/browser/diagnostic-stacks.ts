/**
 * Stacks of page errors and logged Errors in browser_diagnostics (ported from r5d-browser's
 * diagnostic-stacks.ts): structured frames and readable text, redacted and bounded per entry and
 * per response.
 */
import { diagnosticText, isRecordedUrl, redactEmbeddedUrls, sourceUrl } from "./diagnostic-redaction";

/** Structured frames kept per stack, top first. */
export const MAX_STACK_FRAMES = 16;
/** Characters of readable stack text kept per entry. */
export const MAX_STACK_TEXT = 2_500;
/** Stack characters one diagnostics response carries; later stacks are omitted. */
export const DIAGNOSTIC_STACK_BUDGET = 48_000;

/**
 * One stack frame. Line and column are 1-based, as printed in stack text. A frame without a script
 * URL may name its location instead, such as `<anonymous>` (evaluated code) or `native`.
 */
export type StackFrame = {
  functionName?: string;
  url?: string;
  location?: string;
  lineNumber?: number;
  columnNumber?: number;
  /** An awaiting caller (`at async fn`), not a synchronous one. */
  async?: true;
};

export type DiagnosticStack =
  | {
      available: true;
      /** Readable stack: the message lines and one `    at` line per kept frame, URLs redacted. */
      text: string;
      frames: StackFrame[];
      /** Frames in the browser's stack text before the runtime's bounds. Chrome itself records at most `Error.stackTraceLimit` (10 by default) frames. */
      totalFrames: number;
      /** The runtime dropped frames or shortened the text to stay within its bounds. */
      truncated: boolean;
    }
  | { available: false; reason: string };

export type SourceLocation = { url: string; lineNumber: number; columnNumber: number };

const FRAME_LINE = /^\s+at\s+\S/;

/**
 * Parse one V8 frame line (`    at fn (url:1:2)`, `    at url:1:2`, `    at async fn (url:1:2)`,
 * `    at eval (eval at f (url:1:2), <anonymous>:3:4)`). `trailing` is text after the location:
 * console text joins its arguments with spaces, so the argument after a logged Error continues its
 * last frame line.
 */
export function parseStackFrame(line: string): { frame: StackFrame; trailing: string } {
  let rest = line.trim().replace(/^at\s+/, "");
  const frame: StackFrame = {};
  if (rest.startsWith("async ")) {
    frame.async = true;
    rest = rest.slice(6);
  }
  let location: string | undefined,
    trailing = "";
  const close = rest.lastIndexOf(")");
  if (close > 0) {
    // The group that opens the final location, skipping nested eval origins.
    let depth = 0,
      open = -1;
    for (let i = close; i >= 0; i--) {
      if (rest[i] === ")") depth++;
      else if (rest[i] === "(" && --depth === 0) {
        open = i;
        break;
      }
    }
    if (open > 0 && rest[open - 1] === " ") {
      frame.functionName = rest.slice(0, open - 1).slice(0, 300);
      location = rest.slice(open + 1, close);
      trailing = rest.slice(close + 1);
    }
  }
  if (location === undefined) {
    // Unnamed frames have no spaces in their location.
    const space = rest.search(/\s/);
    location = space === -1 ? rest : rest.slice(0, space);
    trailing = space === -1 ? "" : rest.slice(space);
  }
  const position = /^(.*):(\d+):(\d+)$/.exec(location) ?? /^(.*):(\d+)$/.exec(location);
  const where = position?.[1] ?? location;
  if (isRecordedUrl(where)) frame.url = sourceUrl(where);
  // A bare name without a position, such as a React component stack's `at div`.
  else if (frame.functionName === undefined && !position) frame.functionName = redactEmbeddedUrls(where).slice(0, 300);
  else if (where) frame.location = redactEmbeddedUrls(where).slice(0, 300);
  if (position) {
    frame.lineNumber = Number(position[2]);
    if (position[3] !== undefined) frame.columnNumber = Number(position[3]);
  }
  return { frame, trailing };
}

export function formatStackFrame(frame: StackFrame): string {
  const where = frame.url || frame.location;
  const position = frame.lineNumber === undefined ? "" : `:${frame.lineNumber}${frame.columnNumber === undefined ? "" : `:${frame.columnNumber}`}`;
  const location = where ? `${where}${position}` : "";
  const body = frame.functionName ? (location ? `${frame.functionName} (${location})` : frame.functionName) : location || "<unknown>";
  return `    at ${frame.async ? "async " : ""}${body}`;
}

type AvailableStack = Extract<DiagnosticStack, { available: true }>;

/**
 * The first stack in V8 stack text: the message lines before its first frame line and the
 * contiguous frame lines after them, structured and redacted. `message` is the raw text without
 * those frame lines. Undefined without frames.
 */
export function parseStackText(raw: string): { stack: AvailableStack; message: string } | undefined {
  const lines = raw.split("\n");
  const first = lines.findIndex((line) => FRAME_LINE.test(line));
  if (first === -1) return undefined;
  let end = first;
  while (end < lines.length && FRAME_LINE.test(lines[end]!)) end++;
  const parsed = lines.slice(first, end).map(parseStackFrame);
  const frames = parsed.map((entry) => entry.frame);
  const kept = frames.slice(0, MAX_STACK_FRAMES);
  let text = diagnosticText(lines.slice(0, first).join("\n")),
    textTruncated = false;
  for (const frame of kept) {
    const line = formatStackFrame(frame);
    if (text.length + line.length + 1 > MAX_STACK_TEXT) {
      textTruncated = true;
      text += "\n    …";
      break;
    }
    text += `\n${line}`;
  }
  const trailing = parsed
    .map((entry) => entry.trailing.trim())
    .filter(Boolean)
    .join(" ");
  const message = [...lines.slice(0, first), ...(trailing ? [trailing] : []), ...lines.slice(end)].join("\n");
  return { stack: { available: true, text, frames: kept, totalFrames: frames.length, truncated: textTruncated || frames.length > kept.length }, message };
}

/** A location the browser reported with 0-based line and column, in the 1-based form stack text uses. Undefined when it names no script. */
export function reportedLocation(location: { url: string; line?: number; column?: number; lineNumber?: number; columnNumber?: number }): SourceLocation | undefined {
  if (!location.url) return undefined;
  const line = location.lineNumber ?? location.line ?? 0,
    column = location.columnNumber ?? location.column ?? 0;
  return { url: sourceUrl(location.url), lineNumber: line + 1, columnNumber: column + 1 };
}

const NO_ERROR_STACK =
  "The browser supplied no stack for this error, for example because a string or plain object was thrown or the page replaced the Error's stack.";

/**
 * An uncaught error or unhandled rejection from Playwright's `weberror`: the Error's message and
 * name, its stack, and where it was thrown. A thrown value that is not an Error has no stack text;
 * the throw site is still reported when Chrome knows it.
 */
export function pageErrorDiagnostic(error: { name?: string; message?: string; stack?: string }, location?: { url: string; line: number; column: number }) {
  const parsed = error.stack ? parseStackText(error.stack) : undefined;
  const where = location ? reportedLocation(location) : undefined;
  return {
    level: "error",
    text: diagnosticText(error.message ?? ""),
    ...(error.name ? { name: diagnosticText(error.name).slice(0, 200) } : {}),
    ...(where ? { location: where } : {}),
    stack: parsed?.stack ?? ({ available: false, reason: NO_ERROR_STACK } as const),
    category: "page",
  };
}

/**
 * A console message: its text, its call site, and the stack its text carries, typically from a
 * logged Error (`console.error(new Error(...))`). The text then omits the stack's frame lines,
 * which `stack` holds.
 */
export function consoleDiagnostic(type: string, text: string, location: { url: string; lineNumber: number; columnNumber: number }) {
  const where = reportedLocation(location);
  const parsed = parseStackText(text);
  return {
    level: type,
    text: diagnosticText(parsed ? parsed.message : text),
    ...(where ? { location: where } : {}),
    ...(parsed ? { stack: parsed.stack } : {}),
  };
}

/** Keep one diagnostics response bounded: past DIAGNOSTIC_STACK_BUDGET, entries keep their other fields and their stacks say they were omitted. */
export function boundStacks<T extends Record<string, unknown>>(entries: T[]): { entries: T[]; omitted: number } {
  let used = 0,
    omitted = 0;
  const bounded = entries.map((entry) => {
    const stack = entry.stack as DiagnosticStack | undefined;
    if (!stack?.available) return entry;
    const size = stack.text.length + JSON.stringify(stack.frames).length;
    if (used + size <= DIAGNOSTIC_STACK_BUDGET) {
      used += size;
      return entry;
    }
    omitted++;
    return { ...entry, stack: { available: true, omitted: "response_budget", totalFrames: stack.totalFrames } };
  });
  return { entries: bounded, omitted };
}
