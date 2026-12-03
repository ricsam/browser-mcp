import { parseSnapshotInput, type SnapshotTarget } from "./snapshot-input";
import {
  clampWaitMs,
  DEFAULT_WAIT_MS,
  MAX_IGNORE_URLS,
  MAX_NETWORK_QUIET_MS,
  MAX_WAIT_MS,
  MIN_NETWORK_QUIET_MS,
  MIN_WAIT_MS,
  textMatch,
} from "../../../shared/wait-conditions";

export type WaitState = "visible" | "hidden" | "attached" | "detached" | "enabled" | "disabled";
export type WaitInput = {
  target?: SnapshotTarget;
  scope?: SnapshotTarget;
  frames: string[];
  state: WaitState;
  match: "unique" | "any" | "all";
  /** At most MAX_WAIT_MS: one call waits that long at most; repeat the call to keep waiting. */
  timeoutMs: number;
  url?: string;
  loadState?: "load" | "domcontentloaded" | "networkidle";
  /** No counted request started or finished for this long, and none in flight (Threadline !732). */
  networkQuietMs?: number;
  ignoreUrls?: string[];
  /** A pause (`time`, in seconds, as milliseconds), at most timeoutMs. */
  sleepMs?: number;
};
export type NavigationExpectation = { url?: string; waitUntil: "commit" | "domcontentloaded" | "load"; timeoutMs: number };

function timeout(value: unknown): number {
  const result = value ?? 10_000;
  if (typeof result !== "number" || !Number.isInteger(result) || result < 500 || result > 25_000)
    throw new Error("timeoutMs must be an integer from 500 to 25000.");
  return result;
}

/** A wait's timeoutMs: one call waits at most MAX_WAIT_MS, so a larger value waits that long. */
function waitTimeout(value: unknown, fallback: number): number {
  const result = value ?? fallback;
  if (typeof result !== "number" || !Number.isInteger(result) || result < MIN_WAIT_MS)
    throw new Error(`timeoutMs must be an integer of at least ${MIN_WAIT_MS}.`);
  return clampWaitMs(result);
}

const CONDITIONS = ["target", "text", "textGone", "url", "loadState", "networkQuietMs", "time"];

/**
 * The server sends waits in canonical form (text shorthands as targets, timeoutMs clamped);
 * the runtime still accepts the shorthands, with the same meaning, for direct callers.
 */
export function parseWaitInput(input: Readonly<Record<string, unknown>>): WaitInput {
  const conditions = CONDITIONS.filter((key) => input[key] != null);
  if (conditions.length !== 1)
    throw new Error("wait_for requires exactly one of text, textGone, target, url, loadState, networkQuietMs or time.");
  if (input.selector != null || input.ref != null)
    throw new Error("Use target: {selector}, target: {text}, or target: {ref} for element waits.");
  const textKey = input.text != null ? "text" : input.textGone != null ? "textGone" : undefined;
  let query: unknown = input.target;
  if (textKey) {
    const text = input[textKey];
    if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new Error(`${textKey} must be nonempty text.`);
    if (input.exact != null && typeof input.exact !== "boolean") throw new Error("exact must be a boolean.");
    if (textKey === "textGone" && input.state != null && input.state !== "hidden" && input.state !== "detached")
      throw new Error("textGone waits until the text is no longer visible.");
    query = { text, exact: input.exact ?? false };
  } else if (input.exact != null) throw new Error("exact goes with text or textGone.");
  const locator = parseSnapshotInput({ scope: input.scope, query, frames: input.frames });
  for (const target of [locator.scope, locator.query])
    if (target?.name && !target.role) throw new Error("Wait locators require role with name; use target.ref for a discovered element.");
  if (locator.query?.ref && locator.frames.length) throw new Error("A target ref already identifies its frame; omit frames.");
  const state = input.state ?? (textKey === "textGone" ? "hidden" : "visible"),
    match = input.match ?? (textKey ? textMatch(String(state)) : "unique");
  if (!["visible", "hidden", "attached", "detached", "enabled", "disabled"].includes(String(state))) throw new Error("Invalid wait state.");
  if (!["unique", "any", "all"].includes(String(match))) throw new Error("wait_for match must be unique, any or all.");
  if (!locator.query && [input.scope, input.frames, input.state, input.match].some((value) => value != null))
    throw new Error("scope, frames, state and match require an element target.");
  if (input.url != null && (typeof input.url !== "string" || !input.url.trim() || input.url.length > 4000))
    throw new Error("wait_for url must be a nonempty URL glob.");
  if (input.loadState != null && !["load", "domcontentloaded", "networkidle"].includes(String(input.loadState)))
    throw new Error('wait_for loadState must be "load", "domcontentloaded", or "networkidle".');
  const quiet = input.networkQuietMs;
  if (quiet != null && (typeof quiet !== "number" || !Number.isInteger(quiet) || quiet < MIN_NETWORK_QUIET_MS || quiet > MAX_NETWORK_QUIET_MS))
    throw new Error(`networkQuietMs must be an integer from ${MIN_NETWORK_QUIET_MS} to ${MAX_NETWORK_QUIET_MS}.`);
  const ignore = input.ignoreUrls;
  if (ignore != null) {
    if (quiet == null) throw new Error("ignoreUrls goes with networkQuietMs.");
    if (
      !Array.isArray(ignore) ||
      ignore.length < 1 ||
      ignore.length > MAX_IGNORE_URLS ||
      ignore.some((item) => typeof item !== "string" || !item.trim() || item.length > 2000)
    )
      throw new Error(`ignoreUrls must be a list of 1–${MAX_IGNORE_URLS} URL patterns.`);
  }
  const time = input.time;
  if (time != null && (typeof time !== "number" || !Number.isFinite(time) || time < 0)) throw new Error("time must be a number of seconds.");
  const timeoutMs = waitTimeout(
    input.timeoutMs,
    time != null ? MAX_WAIT_MS : quiet != null ? Math.max(DEFAULT_WAIT_MS, (quiet as number) + 5_000) : DEFAULT_WAIT_MS,
  );
  if (quiet != null && (quiet as number) >= timeoutMs) throw new Error("timeoutMs must be longer than networkQuietMs.");
  return {
    target: locator.query,
    scope: locator.scope,
    frames: locator.frames,
    state: state as WaitState,
    match: match as WaitInput["match"],
    timeoutMs,
    ...(input.url ? { url: input.url as string } : {}),
    ...(input.loadState ? { loadState: input.loadState as WaitInput["loadState"] } : {}),
    ...(quiet != null ? { networkQuietMs: quiet as number, ...(ignore ? { ignoreUrls: ignore as string[] } : {}) } : {}),
    ...(time != null ? { sleepMs: Math.min(Math.round((time as number) * 1000), timeoutMs) } : {}),
  };
}

export function parseNavigationExpectation(value: unknown): NavigationExpectation | undefined {
  if (value == null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("expectNavigation must be an object.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["url", "waitUntil", "timeoutMs"].includes(key)))
    throw new Error("Unknown expectNavigation field.");
  if (input.url != null && (typeof input.url !== "string" || !input.url.trim() || input.url.length > 4000))
    throw new Error("expectNavigation url must be a nonempty URL glob.");
  const waitUntil = input.waitUntil ?? "domcontentloaded";
  if (!["commit", "domcontentloaded", "load"].includes(String(waitUntil))) throw new Error("Invalid navigation waitUntil.");
  return {
    waitUntil: waitUntil as NavigationExpectation["waitUntil"],
    timeoutMs: timeout(input.timeoutMs),
    ...(input.url ? { url: input.url as string } : {}),
  };
}
