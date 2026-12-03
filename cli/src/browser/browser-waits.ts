import type { ElementHandle, FrameLocator, Locator, Page } from "playwright-core";
import { waitForLoadState } from "./back-forward-cache";
import { snapshotSelector } from "./snapshot-input";
import type { WaitInput, WaitState } from "./browser-wait-input";
import type { NetworkQuiet, NetworkQuietOptions } from "./browser-events";
import { LONG_REQUEST_MS, MAX_WAIT_MS, urlPatternMatches } from "../../../shared/wait-conditions";

/** The tab's request tracking (BrowserPageEvents), for networkQuietMs waits. */
export type NetworkActivity = {
  networkQuiet(options: NetworkQuietOptions, at?: number): NetworkQuiet;
  busyRequestUrls(options: NetworkQuietOptions & { windowMs: number }, at?: number): string[];
};

// Constant messages: the page URL and page data stay in result fields.
const WAIT_TIMEOUT = `The condition did not match within timeoutMs. Repeat the call to keep waiting (one call waits at most ${MAX_WAIT_MS / 1000} s), or read the page to check the condition.`;
const NETWORK_TIMEOUT = `The network did not stay quiet for networkQuietMs within timeoutMs: network.pending requests were in flight, or requests kept starting (network.busyUrls, untrusted page data). Repeat the call to keep waiting, or leave out polling endpoints with ignoreUrls.`;

// Fixed observation code returns counts only: no HTML, field values, names or
// selector error previews are emitted. Handles prevent nth-match retargeting.
function probeStates(_element: Node, options: { state: WaitState; scope?: Node; frame?: Node; elements: Node[] }) {
  if ((options.scope && !options.scope.isConnected) || (options.frame && !options.frame.isConnected))
    return { matchCount: 0, satisfiedCount: 0, scopeMissing: true };
  const visible = (element: Element): boolean => {
    if (!element.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === "contents")
      return [...element.childNodes].some((child) => {
        if (child instanceof Element) return visible(child);
        if (child.nodeType !== Node.TEXT_NODE || !child.textContent?.trim()) return false;
        const range = document.createRange();
        range.selectNode(child);
        const rect = range.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
    if (style.visibility !== "visible" || !element.checkVisibility()) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const enabled = (element: Element): boolean => {
    if (element.matches(":disabled")) return false;
    for (
      let current: Element | null = element;
      current;
      current = current.parentElement ?? (current.getRootNode() as ShadowRoot).host ?? null
    ) {
      const disabled = current.getAttribute("aria-disabled");
      if (disabled === "true") return false;
      if (disabled === "false") break;
    }
    return true;
  };
  const withinScope = (element: Element) => {
    if (!options.scope) return true;
    for (
      let current: Element | null = element;
      current;
      current = current.parentElement ?? (current.getRootNode() as ShadowRoot).host ?? null
    )
      if (current === options.scope) return true;
    return false;
  };
  const connected = options.elements.filter(
    (element): element is Element => element instanceof Element && element.isConnected && withinScope(element),
  );
  let satisfiedCount = 0;
  for (const element of connected) {
    const matches =
      options.state === "attached"
        ? true
        : options.state === "detached"
          ? false
          : options.state === "visible"
            ? visible(element)
            : options.state === "hidden"
              ? !visible(element)
              : visible(element) && (options.state === "enabled" ? enabled(element) : !enabled(element));
    if (matches) satisfiedCount++;
  }
  return { matchCount: connected.length, satisfiedCount, scopeMissing: false };
}

export async function waitForBrowserCondition(page: Page, input: WaitInput, network?: NetworkActivity) {
  const started = Date.now(),
    deadline = started + input.timeoutMs;
  const result = (matched: boolean, extra: Record<string, unknown> = {}) => ({
    matched,
    elapsedMs: Date.now() - started,
    url: page.url(),
    ...extra,
  });
  const timedOut = (counts: Record<string, unknown> = {}, error = WAIT_TIMEOUT) =>
    result(false, {
      ...counts,
      code: "wait_timeout",
      timeoutMs: input.timeoutMs,
      error,
    });
  const tabClosed = () => result(false, { code: "wait_tab_closed", error: "The tab closed before the condition matched." });
  const invalidTarget = () =>
    result(false, {
      code: "invalid_wait_target",
      error: "Cannot resolve the wait target. Check target, scope and frame selectors with browser_read_page.",
    });
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Wait deadline exceeded")), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  if (input.sleepMs !== undefined) {
    // A pause: nothing in the page is read.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(input.sleepMs!, deadline - Date.now()))));
    return page.isClosed() ? tabClosed() : result(true, { sleptMs: input.sleepMs });
  }
  if (input.networkQuietMs !== undefined) {
    // Runtime-local request tracking only: no renderer round trip, so a busy page cannot hold the wait.
    if (!network) return result(false, { code: "wait_unavailable", error: "This tab has no request tracking yet." });
    const patterns = input.ignoreUrls ?? [];
    const options: NetworkQuietOptions = {
      since: started,
      longRequestMs: LONG_REQUEST_MS,
      ...(patterns.length ? { ignore: (url: string) => patterns.some((pattern) => urlPatternMatches(pattern, url)) } : {}),
    };
    for (;;) {
      if (page.isClosed()) return tabClosed();
      const now = Date.now(),
        quiet = network.networkQuiet(options, now);
      if (!quiet.pending && quiet.quietMs >= input.networkQuietMs) return result(true, { network: quiet });
      if (now >= deadline)
        return timedOut({ network: { ...quiet, busyUrls: network.busyRequestUrls({ ...options, windowMs: input.networkQuietMs }, now) } }, NETWORK_TIMEOUT);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(50, deadline - now))));
    }
  }
  if (!input.target) {
    try {
      // Load states through waitForLoadState: a document restored from the back/forward cache fires none again (!783).
      if (input.url) {
        await page.waitForURL(input.url, { timeout: input.timeoutMs, waitUntil: "commit" });
        await waitForLoadState(page, "domcontentloaded", Math.max(1, deadline - Date.now()));
      } else await waitForLoadState(page, input.loadState!, input.timeoutMs);
      return result(true);
    } catch {
      return timedOut();
    }
  }
  let root: Page | FrameLocator = page;
  let selector: string;
  let scope: Locator | undefined;
  try {
    for (const frame of input.frames) root = root.frameLocator(frame);
    selector = snapshotSelector(page, input.target, true)!;
    scope = input.scope ? root.locator(snapshotSelector(page, input.scope, true)!) : undefined;
  } catch {
    return invalidTarget();
  }
  let counts = { matchCount: 0, satisfiedCount: 0 };
  while (Date.now() < deadline) {
    if (page.isClosed()) return tabClosed();
    try {
      const observed = await bounded(
        (async () => {
          let handle: ElementHandle | null = null;
          let frameHandle: ElementHandle | null = null;
          let elements: ElementHandle[] = [];
          try {
            if (input.frames.length) {
              const frameRoot = root.locator(":root");
              if (!(await frameRoot.count())) return { ...counts, scopeMissing: true };
              frameHandle = await frameRoot.elementHandle({ timeout: Math.max(1, Math.min(250, deadline - Date.now())) });
              if (!frameHandle) return { ...counts, scopeMissing: true };
            }
            if (scope) {
              const count = await scope.count();
              if (count !== 1) return { ...counts, scopeMissing: count === 0, scopeCount: count };
              handle = await scope.elementHandle({ timeout: Math.max(1, Math.min(250, deadline - Date.now())) });
              if (!handle) return { ...counts, scopeMissing: true };
              elements = await handle.$$(selector);
            } else {
              // elementHandles resolves in Playwright's utility world, where our
              // masked snapshots store aria refs. evaluateAll resolves in the
              // main world and would silently lose those refs.
              elements = await root.locator(selector).elementHandles();
            }
            if (!elements.length) {
              const connected = await Promise.all(
                [handle, frameHandle]
                  .filter((element): element is ElementHandle => !!element)
                  .map((element) => element.evaluate((node) => node.isConnected)),
              );
              return { matchCount: 0, satisfiedCount: 0, scopeMissing: connected.some((value) => !value) };
            }
            return await elements[0]!.evaluate(probeStates, {
              state: input.state,
              elements,
              ...(handle ? { scope: handle } : {}),
              ...(frameHandle ? { frame: frameHandle } : {}),
            });
          } finally {
            await Promise.allSettled(
              [...elements, ...(handle ? [handle] : []), ...(frameHandle ? [frameHandle] : [])].map((element) => element.dispose()),
            );
          }
        })(),
      );
      if ("scopeCount" in observed && observed.scopeCount > 1)
        return result(false, {
          code: "ambiguous_wait_scope",
          scopeMatchCount: observed.scopeCount,
          error: "Scope matched multiple elements. Narrow scope or use a unique ref from browser_read_page.",
        });
      counts = { matchCount: observed.matchCount, satisfiedCount: observed.satisfiedCount };
      if (!observed.scopeMissing) {
        if (input.match === "unique" && counts.matchCount > 1)
          return result(false, {
            ...counts,
            code: "ambiguous_wait_target",
            error: "Target matched multiple elements. Narrow target/scope, or explicitly choose match: any or all.",
          });
        const absent = counts.matchCount === 0 && (input.state === "hidden" || input.state === "detached");
        const matched =
          absent ||
          (counts.matchCount > 0 && (input.match === "any" ? counts.satisfiedCount > 0 : counts.satisfiedCount === counts.matchCount));
        if (matched) return result(true, { ...counts, state: input.state, match: input.match });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/strict mode violation/i.test(message))
        return result(false, {
          code: "ambiguous_wait_scope",
          error: "A scope or frame selector matched multiple elements. Use a unique scope and frame path.",
        });
      if (Date.now() >= deadline) return timedOut(counts);
      if (!/Timeout|detached|frame.*not found|Failed to find frame|Execution context|navigation|Target closed/i.test(message))
        return invalidTarget();
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(50, deadline - Date.now()))));
  }
  return timedOut(counts);
}
