import type { CDPSession, Frame, Page } from "playwright-core";
import { RuntimeFault } from "../runtime/failures";
import type { CommandScope } from "../runtime/plugins";

/**
 * browser_performance_metrics: Chrome's performance counters for a tab (CDP Performance.getMetrics),
 * with the change since the agent session's previous snapshot of the same tab.
 *
 * Chrome counts layouts, style recalculations and script and task time from when the Performance
 * domain is enabled, so each tab keeps one session with it enabled from its first snapshot until the
 * tab closes or the runtime disconnects: snapshots of the tab compare against one baseline. A move
 * to another renderer process (a navigation can do that) starts the counters again: a snapshot says
 * countersRestarted when Chrome's counters went down, and every snapshot counts the main frame's
 * navigations since the previous one, since Chrome tells no renderer process apart.
 */

const CDP_CALL_TIMEOUT_MS = 10_000;

/** Chrome's metric names, by where a snapshot reports them. Durations are seconds in Chrome, milliseconds here. */
const GAUGES = {
  memory: { JSHeapUsedSize: "jsHeapUsedBytes", JSHeapTotalSize: "jsHeapTotalBytes", DetachedScriptStates: "detachedScriptStates" },
  dom: { Documents: "documents", Frames: "frames", Nodes: "nodes", LayoutObjects: "layoutObjects", JSEventListeners: "jsEventListeners" },
} as const;
const COUNTERS = {
  LayoutCount: "layoutCount",
  LayoutDuration: "layoutMs",
  RecalcStyleCount: "recalcStyleCount",
  RecalcStyleDuration: "recalcStyleMs",
  ScriptDuration: "scriptMs",
  V8CompileDuration: "v8CompileMs",
  TaskDuration: "taskMs",
} as const;
const DURATIONS = new Set(["LayoutDuration", "RecalcStyleDuration", "ScriptDuration", "V8CompileDuration", "TaskDuration"]);

/**
 * One tab's counting session. `lastAt` and `lastCounters` are the tab's latest snapshot by any agent
 * session; `restartedAfter` is set when Chrome's counters went down since then: they started again in
 * another renderer process some time after that snapshot. `navigations` counts the main frame's
 * navigations (also same-document ones) since the tracker started.
 */
type Tracker = { cdp: CDPSession; since: number; serial: number; navigations: number; stop: () => void; lastAt?: number; lastCounters?: Map<string, number>; restartedAfter?: number };
type Snapshot = { at: number; serial: number; navigations: number; values: Map<string, number> };

const scopeKey = (scope: CommandScope) => JSON.stringify([scope.browserId, scope.tokenId, scope.sessionKey, scope.instanceId]);
const round = (value: number) => Math.round(value * 10) / 10;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Timeout: Chrome did not answer")), ms)))]).finally(() => clearTimeout(timer));
}

export class PerformanceMetrics {
  private readonly trackers = new Map<string, Promise<Tracker>>();
  /** Each agent session's previous snapshot of each tab. */
  private readonly previous = new Map<string, Snapshot>();
  private serial = 0;

  private tracker(tabId: string, page: Page): Promise<Tracker> {
    let tracker = this.trackers.get(tabId);
    if (!tracker) {
      const serial = ++this.serial;
      tracker = (async () => {
        const cdp = await page.context().newCDPSession(page);
        try {
          await cdp.send("Performance.enable");
        } catch (error) {
          void cdp.detach().catch(() => undefined);
          throw error;
        }
        const entry: Tracker = { cdp, since: Date.now(), serial, navigations: 0, stop: () => page.off("framenavigated", navigated) };
        const navigated = (frame: Frame) => {
          if (!frame.parentFrame()) entry.navigations++;
        };
        page.on("framenavigated", navigated);
        return entry;
      })();
      this.trackers.set(tabId, tracker);
      // A tracker that could not start is not kept: the next snapshot tries again.
      tracker.catch(() => {
        if (this.trackers.get(tabId) === tracker) this.trackers.delete(tabId);
      });
    }
    return tracker;
  }

  private drop(tabId: string) {
    const tracker = this.trackers.get(tabId);
    this.trackers.delete(tabId);
    void tracker?.then((entry) => { entry.stop(); return entry.cdp.detach(); }).catch(() => undefined);
  }

  /** Read the counters, after a garbage collection when `gc`. One retry with a fresh session when the tab's session went away. */
  private async read(tabId: string, page: Page, gc: boolean): Promise<{ tracker: Tracker; metrics: Map<string, number>; collected: boolean }> {
    for (let attempt = 0; ; attempt++) {
      let tracker: Tracker;
      try {
        tracker = await withTimeout(this.tracker(tabId, page), CDP_CALL_TIMEOUT_MS);
      } catch {
        throw new RuntimeFault("metrics_unavailable", "Chrome did not start its performance counters for this tab, for example because a script blocks the page. Nothing was changed; try again once the page answers (browser_wait_for).", false, undefined, true);
      }
      try {
        let collected = false;
        if (gc) {
          await withTimeout(tracker.cdp.send("HeapProfiler.collectGarbage"), CDP_CALL_TIMEOUT_MS);
          collected = true;
        }
        const { metrics } = await withTimeout(tracker.cdp.send("Performance.getMetrics"), CDP_CALL_TIMEOUT_MS);
        return { tracker, metrics: new Map(metrics.map((metric) => [metric.name, metric.value])), collected };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The session went away (the tab's target changed or detached): start counting again once.
        if (attempt === 0 && /closed|detached|Session|Target/i.test(message) && !page.isClosed()) {
          const current = this.trackers.get(tabId);
          if (current && (await current.catch(() => undefined)) === tracker) this.drop(tabId);
          continue;
        }
        throw new RuntimeFault("metrics_unavailable", "Chrome did not report the tab's performance counters in time, for example because a script blocks the page. Nothing was changed; try again once the page answers (browser_wait_for).", false, undefined, true);
      }
    }
  }

  async snapshot(tabId: string, page: Page, scope: CommandScope, gc: boolean): Promise<Record<string, unknown>> {
    const { tracker, metrics, collected } = await this.read(tabId, page, gc);
    const at = Date.now();
    const value = (name: string) => {
      const raw = metrics.get(name);
      if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
      return DURATIONS.has(name) ? round(raw * 1000) : Math.round(raw);
    };
    const group = (names: Record<string, string>) =>
      Object.fromEntries(Object.entries(names).flatMap(([name, key]) => {
        const current = value(name);
        return current === undefined ? [] : [[key, current]];
      }));
    const values = new Map<string, number>();
    for (const name of [...Object.keys(GAUGES.memory), ...Object.keys(GAUGES.dom), ...Object.keys(COUNTERS)]) {
      const current = value(name);
      if (current !== undefined) values.set(name, current);
    }
    const key = `${scopeKey(scope)}\u0000${tabId}`;
    const before = this.previous.get(key);
    this.previous.set(key, { at, serial: tracker.serial, navigations: tracker.navigations, values });
    // Chrome's counters went down since the tab's latest snapshot: they started again in another renderer process.
    const counters = new Map(Object.keys(COUNTERS).flatMap((name) => (values.has(name) ? [[name, values.get(name)!] as const] : [])));
    if (tracker.lastCounters && tracker.lastAt !== undefined && [...counters].some(([name, current]) => current < (tracker.lastCounters!.get(name) ?? 0))) tracker.restartedAfter = tracker.lastAt;
    tracker.lastAt = at;
    tracker.lastCounters = counters;
    // This session's previous snapshot counted with another session, or before the counters started again.
    const restarted = !!before && (before.serial !== tracker.serial || (tracker.restartedAfter !== undefined && tracker.restartedAfter >= before.at));
    const difference = (names: Record<string, string>, counters: boolean) =>
      Object.fromEntries(Object.entries(names).flatMap(([name, field]) => {
        const now = values.get(name), then = before?.values.get(name);
        if (now === undefined || then === undefined || (counters && restarted)) return [];
        return [[field, DURATIONS.has(name) ? round(now - then) : now - then]];
      }));
    return {
      capturedAt: new Date(at).toISOString(),
      garbageCollected: collected,
      memory: group(GAUGES.memory),
      dom: group(GAUGES.dom),
      work: group(COUNTERS),
      ...(tracker.restartedAfter === undefined
        ? { countingSince: new Date(tracker.since).toISOString() }
        : { countingRestartedAfter: new Date(tracker.restartedAfter).toISOString() }),
      ...(before
        ? {
            sincePrevious: {
              previousAt: new Date(before.at).toISOString(),
              elapsedMs: at - before.at,
              ...(before.serial === tracker.serial ? { mainFrameNavigations: tracker.navigations - before.navigations } : {}),
              memory: difference(GAUGES.memory, false),
              dom: difference(GAUGES.dom, false),
              ...(restarted ? { countersRestarted: true } : { work: difference(COUNTERS, true) }),
            },
          }
        : {}),
      notes: [
        "memory and dom are values now: the JavaScript heap of the tab's renderer process in bytes (a same-site tab sharing that process counts too), and the documents, frames, DOM nodes, layout objects and JavaScript event listeners alive in it. detachedScriptStates counts documents that are gone but still held in memory, a common leak.",
        "work counts layouts, style recalculations and their milliseconds, and the milliseconds of script, script compilation and main-thread tasks, since countingSince: the tab's first snapshot. When the tab moved to another renderer process (a navigation can do that), Chrome counts again from zero there, some time after countingRestartedAfter.",
        "sincePrevious is the change since this agent session's previous snapshot of this tab: growth of nodes, listeners or heap across a repeated action suggests a leak (compare with gc: true), and many layouts or style recalculations per action suggest layout thrashing. mainFrameNavigations counts the tab's navigations in between (same-document ones too): across a new document the dom and memory differences compare two pages, and when it moved the tab to another renderer process the work differences leave out what the previous process did. countersRestarted means the counters visibly started again since then, so work has no difference.",
        ...(collected ? [] : ["Without gc: true the heap includes garbage not yet collected, so it rises and falls on its own."]),
      ],
    };
  }

  tabClosed(tabId: string) {
    this.drop(tabId);
    for (const key of this.previous.keys()) if (key.endsWith(`\u0000${tabId}`)) this.previous.delete(key);
  }

  sessionEnded(scope: CommandScope) {
    const prefix = `${scopeKey(scope)}\u0000`;
    for (const key of this.previous.keys()) if (key.startsWith(prefix)) this.previous.delete(key);
  }

  disconnected() {
    for (const tabId of [...this.trackers.keys()]) this.drop(tabId);
    this.previous.clear();
  }
}
