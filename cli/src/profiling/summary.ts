/** Bounded summaries of recorded CPU profiles, traces and sampled heap profiles
 * (browser_profile; CPU and trace summaries ported from r5d-browser's
 * browser-profile-summary.ts): where the main thread spent its time, the long
 * tasks that blocked it, the interactions that waited for it, and which
 * functions allocated the memory. Pure data transforms; the recorded files hold
 * the complete data, and every capped list says how many entries it left out. */

/** Main-thread work at least this long is a long task, as in Chrome DevTools. */
export const LONG_TASK_MS = 50;
const TOP_FUNCTIONS = 15;
const TOP_LONG_TASKS = 10;
const TOP_IN_TASK = 3;
const TOP_ACTIVITIES = 5;
const TOP_INTERACTIONS = 10;
const TOP_EVENT_HANDLERS = 10;
/** Share of busy time below which a function is not listed. */
const MIN_SHARE = 0.005;
/** What names an interaction, in this order: what the user did. keydown comes
 * before click because Enter on a button also clicks it. Otherwise the
 * slowest event names it, such as a slow pointerdown of a long press. */
const MAIN_EVENTS = ["keydown", "click", "contextmenu"];
const OMITTED_NOTE =
  "A list's Omitted count (topFunctionsOmitted for topFunctions) says how many entries the list left out; a list without one is complete. Functions under 0.5 % of the busy time are never listed. The saved file has everything.";

/** `{<list>Omitted: count}` when a capped list left entries out. */
function omitted(list: string, count: number): { [key: string]: number } {
  return count > 0 ? { [`${list}Omitted`]: count } : {};
}

export type CpuCallFrame = { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number; scriptId?: string | number };
export type CpuProfileNode = { id: number; callFrame: CpuCallFrame; parent?: number; children?: number[] };
/** Chrome's `.cpuprofile` shape; times are microseconds. */
export type CpuProfile = { nodes: CpuProfileNode[]; startTime: number; endTime: number; samples?: number[]; timeDeltas?: number[] };

export type FunctionTime = {
  functionName: string;
  url?: string;
  /** 1-based, as DevTools and stack text show it. */
  lineNumber?: number;
  columnNumber?: number;
  selfMs: number;
  totalMs?: number;
  selfPercent?: number;
};

const ms = (microseconds: number) => Math.round(microseconds / 100) / 10;
/** Pseudo-frames V8 samples outside JavaScript. */
const IDLE = "(idle)",
  PROGRAM = "(program)",
  GC = "(garbage collector)",
  ROOT = "(root)";
const SPECIAL = new Set([IDLE, PROGRAM, GC, ROOT]);

type FunctionInfo = { key: string; name: string; frame: CpuCallFrame };
/** Sampled self time per function (and inclusive time, when asked for) in
 * microseconds, and the busy (non-idle) time they are a share of. */
type FunctionTimes = { busy: number; functions: { info: FunctionInfo; time: number; total?: number }[] };

/** Samples and call tree of one CPU profile, indexed for summaries. */
export class CpuProfileIndex {
  readonly times: Float64Array;
  readonly durations: Float64Array;
  readonly sampleNodes: Int32Array;
  private readonly nodeFunction = new Map<number, FunctionInfo>();
  private readonly parent = new Map<number, number>();
  private readonly children = new Map<number, number[]>();
  readonly startTime: number;
  readonly endTime: number;

  constructor(profile: CpuProfile) {
    this.startTime = profile.startTime;
    this.endTime = profile.endTime;
    for (const node of profile.nodes) {
      const frame = node.callFrame ?? {};
      const special = !frame.url && SPECIAL.has(frame.functionName ?? "");
      const key = special ? frame.functionName! : `${frame.functionName ?? ""}\u0000${frame.url ?? ""}\u0000${frame.lineNumber ?? -1}\u0000${frame.columnNumber ?? -1}`;
      this.nodeFunction.set(node.id, { key, name: special ? frame.functionName! : frame.functionName || "(anonymous)", frame });
      if (node.parent !== undefined) this.parent.set(node.id, node.parent);
      for (const child of node.children ?? []) this.parent.set(child, node.id);
    }
    for (const [child, parent] of this.parent) {
      const list = this.children.get(parent);
      if (list) list.push(child);
      else this.children.set(parent, [child]);
    }
    const samples = profile.samples ?? [],
      deltas = profile.timeDeltas ?? [];
    const count = Math.min(samples.length, deltas.length);
    // V8 occasionally reports a sample slightly out of order; sort by time.
    const order = Array.from({ length: count }, (_, i) => i);
    const raw = new Float64Array(count);
    let time = profile.startTime;
    for (let i = 0; i < count; i++) raw[i] = time += deltas[i]!;
    order.sort((a, b) => raw[a]! - raw[b]!);
    this.times = new Float64Array(count);
    this.sampleNodes = new Int32Array(count);
    this.durations = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      this.times[i] = raw[order[i]!]!;
      this.sampleNodes[i] = samples[order[i]!]!;
    }
    // A sample stands for the time until the next one, as in DevTools.
    for (let i = 0; i < count; i++) this.durations[i] = Math.max(0, (i + 1 < count ? this.times[i + 1]! : profile.endTime) - this.times[i]!);
  }

  get sampleCount() {
    return this.times.length;
  }

  private info(node: number): FunctionInfo {
    return this.nodeFunction.get(node) ?? { key: `?${node}`, name: "(unknown)", frame: {} };
  }

  /** Index of the first sample at or after `time`. */
  private lowerBound(time: number) {
    let low = 0,
      high = this.times.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.times[mid]! < time) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** Sampled time by pseudo-frame category, in microseconds. */
  breakdown(start = -Infinity, end = Infinity) {
    const totals = { idle: 0, javascript: 0, program: 0, gc: 0 };
    for (let i = start === -Infinity ? 0 : this.lowerBound(start); i < this.times.length && this.times[i]! < end; i++) {
      const key = this.info(this.sampleNodes[i]!).key,
        duration = this.durations[i]!;
      if (key === IDLE) totals.idle += duration;
      else if (key === PROGRAM) totals.program += duration;
      else if (key === GC) totals.gc += duration;
      else if (key !== ROOT) totals.javascript += duration;
    }
    return totals;
  }

  /** Self time per function with samples, optionally within [start, end),
   * with inclusive time when `totals` is set. Pseudo-frames such as (program)
   * are included only with `pseudo`: inside a window they explain native work
   * in a long task. */
  functionTimes(options: { start?: number; end?: number; totals?: boolean; pseudo?: boolean } = {}): FunctionTimes {
    const self = new Map<string, { info: FunctionInfo; time: number }>();
    const nodeSelf = new Map<number, number>();
    const begin = options.start === undefined ? 0 : this.lowerBound(options.start);
    let window = 0;
    for (let i = begin; i < this.times.length && (options.end === undefined || this.times[i]! < options.end); i++) {
      const node = this.sampleNodes[i]!,
        duration = this.durations[i]!;
      window += duration;
      nodeSelf.set(node, (nodeSelf.get(node) ?? 0) + duration);
      const info = this.info(node);
      const entry = self.get(info.key);
      if (entry) entry.time += duration;
      else self.set(info.key, { info, time: duration });
    }
    const totals = options.totals ? this.functionTotals(nodeSelf) : undefined;
    return {
      busy: window - (self.get(IDLE)?.time ?? 0),
      functions: [...self.values()]
        .filter(({ info, time }) => time > 0 && info.key !== IDLE && info.key !== ROOT && (options.pseudo || !SPECIAL.has(info.key)))
        .map(({ info, time }) => ({ info, time, ...(totals ? { total: totals.get(info.key) ?? time } : {}) })),
    };
  }

  /** Inclusive time per function: a node's own time plus its descendants',
   * counted once per function on a path so recursion is not double counted. */
  private functionTotals(nodeSelf: Map<number, number>) {
    const inclusive = new Map<number, number>();
    const roots = [...this.nodeFunction.keys()].filter((id) => !this.parent.has(id));
    // Post-order without recursion: deep call trees must not overflow the stack.
    const order: number[] = [];
    const stack = [...roots];
    while (stack.length) {
      const node = stack.pop()!;
      order.push(node);
      for (const child of this.children.get(node) ?? []) stack.push(child);
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const node = order[i]!;
      let total = nodeSelf.get(node) ?? 0;
      for (const child of this.children.get(node) ?? []) total += inclusive.get(child) ?? 0;
      inclusive.set(node, total);
    }
    const totals = new Map<string, number>(),
      active = new Map<string, number>();
    const walk: { node: number; exit: boolean }[] = roots.map((node) => ({ node, exit: false }));
    while (walk.length) {
      const { node, exit } = walk.pop()!;
      const key = this.info(node).key;
      if (exit) {
        active.set(key, active.get(key)! - 1);
        continue;
      }
      if (!active.get(key)) totals.set(key, (totals.get(key) ?? 0) + (inclusive.get(node) ?? 0));
      active.set(key, (active.get(key) ?? 0) + 1);
      walk.push({ node, exit: true });
      for (const child of this.children.get(node) ?? []) walk.push({ node: child, exit: false });
    }
    return totals;
  }

  /** Spans of consecutive non-idle samples: the renderer's main thread was
   * busy without returning to its event loop. */
  busyPeriods(minimumMs: number) {
    const periods: { start: number; end: number }[] = [];
    let start = -1,
      end = 0;
    for (let i = 0; i < this.times.length; i++) {
      const idle = this.info(this.sampleNodes[i]!).key === IDLE;
      if (!idle) {
        if (start === -1) start = this.times[i]!;
        end = this.times[i]! + this.durations[i]!;
      } else if (start !== -1) {
        periods.push({ start, end });
        start = -1;
      }
    }
    if (start !== -1) periods.push({ start, end });
    return periods.filter((period) => period.end - period.start >= minimumMs * 1000);
  }
}

function describe(info: FunctionInfo): Omit<FunctionTime, "selfMs"> {
  const { frame } = info;
  if (SPECIAL.has(info.key)) return { functionName: info.key };
  return {
    functionName: info.name,
    ...(frame.url ? { url: frame.url } : {}),
    ...(frame.lineNumber !== undefined && frame.lineNumber >= 0 ? { lineNumber: frame.lineNumber + 1 } : {}),
    ...(frame.columnNumber !== undefined && frame.columnNumber >= 0 ? { columnNumber: frame.columnNumber + 1 } : {}),
  };
}

/** The busiest functions, at most `limit`, and how many it left out.
 * Functions under MIN_SHARE of the busy time are never listed: below that,
 * sampling noise and automation scripts dominate. `selfPercent` comes with
 * inclusive times. */
function topFunctions({ busy, functions }: FunctionTimes, limit: number): { listed: FunctionTime[]; omitted: number } {
  const listed = functions
    .filter(({ time }) => time >= busy * MIN_SHARE)
    .sort((a, b) => b.time - a.time)
    .slice(0, limit)
    .map(({ info, time, total }) => ({
      ...describe(info),
      selfMs: ms(time),
      ...(total === undefined ? {} : { totalMs: ms(total), ...(busy > 0 ? { selfPercent: Math.round((time / busy) * 1000) / 10 } : {}) }),
    }));
  return { listed, omitted: functions.length - listed.length };
}

/** Several sample profiles' function times as one, such as those of a trace's
 * renderer main threads. */
function mergeFunctionTimes(parts: FunctionTimes[]): FunctionTimes {
  const functions = new Map<string, { info: FunctionInfo; time: number }>();
  let busy = 0;
  for (const part of parts) {
    busy += part.busy;
    for (const { info, time } of part.functions) {
      const entry = functions.get(info.key);
      if (entry) entry.time += time;
      else functions.set(info.key, { info, time });
    }
  }
  return { busy, functions: [...functions.values()] };
}

/** Summary of a `.cpuprofile`: time by category, the busiest functions, and the
 * longest busy periods (long-task evidence) with their busiest functions. */
export function summarizeCpuProfile(profile: CpuProfile) {
  const index = new CpuProfileIndex(profile);
  const breakdown = index.breakdown();
  const busy = index.busyPeriods(LONG_TASK_MS);
  const periods = [...busy]
    .sort((a, b) => b.end - b.start - (a.end - a.start))
    .slice(0, TOP_LONG_TASKS)
    .sort((a, b) => a.start - b.start);
  const intervals = [...index.durations].filter((value) => value > 0).sort((a, b) => a - b);
  const functions = topFunctions(index.functionTimes({ totals: true }), TOP_FUNCTIONS);
  return {
    durationMs: ms(profile.endTime - profile.startTime),
    samples: index.sampleCount,
    medianSampleIntervalUs: intervals.length ? Math.round(intervals[intervals.length >> 1]!) : null,
    timeMs: { javascript: ms(breakdown.javascript), nativeAndRendering: ms(breakdown.program), garbageCollection: ms(breakdown.gc), idle: ms(breakdown.idle) },
    topFunctions: functions.listed,
    ...omitted("topFunctions", functions.omitted),
    longTaskThresholdMs: LONG_TASK_MS,
    busyPeriodCount: busy.length,
    busyPeriods: periods.map((period) => {
      const inPeriod = topFunctions(index.functionTimes({ start: period.start, end: period.end, pseudo: true }), TOP_IN_TASK);
      return {
        startMs: ms(period.start - profile.startTime),
        durationMs: ms(period.end - period.start),
        topFunctions: inPeriod.listed,
        ...omitted("topFunctions", inPeriod.omitted),
      };
    }),
    ...omitted("busyPeriods", busy.length - periods.length),
    notes: [
      "busyPeriods are spans of consecutive non-idle samples on the renderer's main thread: long-task evidence from sampling, so tasks without an idle sample between them merge.",
      "selfPercent is a share of non-idle sampled time. (program) is native browser work outside JavaScript, such as style, layout, paint and parsing. Frames without a URL include browser automation scripts and evaluated code.",
      OMITTED_NOTE,
    ],
  };
}

type TraceEvent = {
  name?: string;
  cat?: string;
  ph?: string;
  pid?: number;
  tid?: number;
  ts?: number;
  dur?: number;
  id?: string | number;
  args?: Record<string, any>;
};

/** Main-thread trace events DevTools groups into these categories. */
const ACTIVITY: Record<string, "scripting" | "rendering" | "painting" | "loading" | "gc"> = {
  EventDispatch: "scripting",
  FunctionCall: "scripting",
  TimerFire: "scripting",
  FireAnimationFrame: "scripting",
  FireIdleCallback: "scripting",
  EvaluateScript: "scripting",
  "v8.compile": "scripting",
  "v8.compileModule": "scripting",
  "v8.evaluateModule": "scripting",
  "V8.CompileCode": "scripting",
  RunMicrotasks: "scripting",
  XHRReadyStateChange: "scripting",
  XHRLoad: "scripting",
  Layout: "rendering",
  UpdateLayoutTree: "rendering",
  RecalculateStyles: "rendering",
  HitTest: "rendering",
  PrePaint: "rendering",
  Layerize: "rendering",
  "IntersectionObserverController::computeIntersections": "rendering",
  Paint: "painting",
  PaintImage: "painting",
  "Decode Image": "painting",
  Commit: "painting",
  ParseHTML: "loading",
  ParseAuthorStyleSheet: "loading",
  MinorGC: "gc",
  MajorGC: "gc",
  "BlinkGC.AtomicPhase": "gc",
  "V8.GC_SCAVENGER": "gc",
  "V8.GC_MARK_COMPACTOR": "gc",
};
type Activity = { thread: string; ts: number; dur: number; name: string; detail?: string; category: string; child: number };

function activityDetail(event: TraceEvent): string | undefined {
  const data = event.args?.data ?? event.args?.beginData ?? {};
  // FunctionCall positions are 1-based in traces, unlike CPU profile frames.
  const detail =
    event.name === "EventDispatch"
      ? data.type
      : event.name === "FunctionCall"
        ? [data.functionName || undefined, data.url ? `${data.url}${data.lineNumber !== undefined ? `:${data.lineNumber}` : ""}` : undefined].filter(Boolean).join(" ")
        : data.url;
  return typeof detail === "string" && detail ? detail.slice(0, 200) : undefined;
}

/** One V8 profile in a trace: `Profile` names the sampled thread, `ProfileChunk`s carry its samples. */
type ProfileChunks = { pid: number; tid?: number; startTime?: number; nodes: Map<number, CpuProfileNode>; chunks: { ts: number; samples: number[]; deltas: number[] }[] };

/** An Event Timing entry that belongs to an interaction. `ts` is its start in
 * trace time; the other times are the page's performance.now() milliseconds. */
type InteractionEvent = {
  pid: number;
  frame: string;
  interactionId: number;
  ts: number;
  type: string;
  timeStamp: number;
  duration: number;
  processingStart: number;
  processingEnd: number;
};

const tenths = (milliseconds: number) => Math.round(milliseconds * 10) / 10;

/** One interaction from its Event Timing entries, measured as INP measures it:
 * its latency is its slowest entry's, from the input to the next paint. The
 * breakdown covers the interaction's event handlers that ran in between: a
 * click's pointerdown, pointerup and click, or a keydown and the keyup that
 * waited for it. Input delay lasts until the first started, processing until
 * the last ended, and presentation delay until the paint. A key or button
 * held down presents its events in separate frames; the time it was held is
 * not latency. */
function describeInteraction(events: InteractionEvent[], origin: number) {
  const slowest = events.reduce((a, b) => (b.duration > a.duration || (b.duration === a.duration && b.timeStamp < a.timeStamp) ? b : a));
  const start = slowest.timeStamp,
    paint = start + slowest.duration;
  const handled = events.filter((event) => event === slowest || (event.processingStart >= start && event.processingEnd <= paint));
  const processingStart = Math.min(Math.max(start, handled.reduce((first, event) => Math.min(first, event.processingStart), Infinity)), paint);
  const processingEnd = Math.min(handled.reduce((last, event) => Math.max(last, event.processingEnd), processingStart), paint);
  return {
    type: MAIN_EVENTS.find((type) => handled.some((event) => event.type === type)) ?? slowest.type,
    startMs: ms(slowest.ts - origin),
    latencyMs: tenths(slowest.duration),
    inputDelayMs: tenths(processingStart - start),
    processingMs: tenths(processingEnd - processingStart),
    presentationDelayMs: tenths(paint - processingEnd),
  };
}

/** Collects what a trace summary and the tab-scoped trace file need while the
 * trace streams in. Chrome delivers events grouped by buffer, not by time, so
 * everything is resolved in finish(). */
export class TraceCollector {
  private readonly threadNames = new Map<string, string>();
  private readonly processNames = new Map<number, string>();
  private readonly startFrames: { frame: string; processId?: number; parent?: string; main: boolean }[] = [];
  private readonly commits: { frame: string; processId?: number; parent?: string; ts: number }[] = [];
  private browserPid?: number;
  private origin?: number;
  private first = Infinity;
  private last = -Infinity;
  private readonly tasks = new Map<string, { count: number; busy: number; long: { ts: number; dur: number }[] }>();
  /** RunTask slice boundaries (`B`/`E`): Chrome writes these for a task that was
   * still running when tracing stopped. Matched in finish(). */
  private readonly taskBoundaries = new Map<string, { ts: number; begin: boolean }[]>();
  private readonly activities: Activity[] = [];
  private readonly profiles = new Map<string, ProfileChunks>();
  /** Chrome's Event Timing entries of interactions: input delay, handlers, next paint. */
  private readonly interactionEvents: InteractionEvent[] = [];
  /** Event Timing entries without an interaction, such as hover events, by
   * process. They end at an interaction's paint and would repeat its latency,
   * so only their number is reported. */
  private readonly eventsWithoutInteraction = new Map<number, number>();
  /** Bounds for pathological traces; the summary says when one was reached. */
  private activitiesDropped = 0;
  private interactionEventsDropped = 0;
  events = 0;

  observe(event: TraceEvent) {
    this.events++;
    const pid = event.pid ?? -1,
      thread = `${pid}:${event.tid ?? -1}`;
    if (event.ph === "M") {
      if (event.name === "thread_name") this.threadNames.set(thread, String(event.args?.name ?? ""));
      if (event.name === "process_name") this.processNames.set(pid, String(event.args?.name ?? ""));
      return;
    }
    if (typeof event.ts === "number" && event.ts > 0) {
      this.first = Math.min(this.first, event.ts);
      this.last = Math.max(this.last, event.ts + (event.dur ?? 0));
    }
    const data = event.args?.data;
    if (event.name === "RunTask" && (event.ph === "B" || event.ph === "E") && typeof event.ts === "number") {
      const boundaries = this.taskBoundaries.get(thread) ?? [];
      if (boundaries.length < 10_000) boundaries.push({ ts: event.ts, begin: event.ph === "B" });
      this.taskBoundaries.set(thread, boundaries);
      return;
    }
    if (event.name === "EventTiming" && event.ph === "b" && typeof data?.type === "string" && typeof data.duration === "number" && typeof event.ts === "number") {
      const interactionId = Number(data.interactionId);
      const { timeStamp, processingStart, processingEnd } = data;
      if (!(interactionId > 0)) this.eventsWithoutInteraction.set(pid, (this.eventsWithoutInteraction.get(pid) ?? 0) + 1);
      // DevTools drops interaction entries without their timings, too.
      else if (![timeStamp, processingStart, processingEnd].every(Number.isFinite)) return;
      else if (this.interactionEvents.length >= 50_000) this.interactionEventsDropped++;
      else
        this.interactionEvents.push({
          pid,
          frame: String(data.frame ?? ""),
          interactionId,
          ts: event.ts,
          type: data.type.slice(0, 100),
          timeStamp,
          duration: data.duration,
          processingStart,
          processingEnd,
        });
      return;
    }
    if (event.name === "TracingStartedInBrowser" && data) {
      this.browserPid = pid;
      this.origin = event.ts;
      for (const frame of data.frames ?? [])
        if (typeof frame?.frame === "string")
          this.startFrames.push({ frame: frame.frame, processId: frame.processId, parent: frame.parent, main: frame.isOutermostMainFrame ?? !frame.parent });
      return;
    }
    if (event.name === "FrameCommittedInBrowser" && typeof data?.frame === "string") {
      this.commits.push({ frame: data.frame, processId: data.processId, parent: data.parent, ts: event.ts ?? 0 });
      return;
    }
    if (event.name === "Profile" && event.id !== undefined) {
      const profile = this.profileFor(pid, event.id);
      profile.startTime = data?.startTime;
      profile.tid = event.tid;
      return;
    }
    if (event.name === "ProfileChunk" && event.id !== undefined && data) {
      const profile = this.profileFor(pid, event.id);
      for (const node of data.cpuProfile?.nodes ?? []) if (typeof node?.id === "number") profile.nodes.set(node.id, node);
      const samples: number[] = data.cpuProfile?.samples ?? [],
        deltas: number[] = data.timeDeltas ?? [];
      if (samples.length) profile.chunks.push({ ts: event.ts ?? 0, samples, deltas });
      return;
    }
    if (event.ph !== "X" || typeof event.ts !== "number" || typeof event.dur !== "number") return;
    if (event.name === "RunTask") {
      const task = this.tasks.get(thread) ?? { count: 0, busy: 0, long: [] };
      task.count++;
      task.busy += event.dur;
      if (event.dur >= LONG_TASK_MS * 1000) task.long.push({ ts: event.ts, dur: event.dur });
      this.tasks.set(thread, task);
      return;
    }
    const category = event.name ? ACTIVITY[event.name] : undefined;
    if (!category || event.dur < 100) return;
    if (this.activities.length >= 200_000) {
      this.activitiesDropped++;
      return;
    }
    this.activities.push({ thread, ts: event.ts, dur: event.dur, name: event.name!, detail: activityDetail(event), category, child: 0 });
  }

  private profileFor(pid: number, id: string | number) {
    const key = `${pid}:${id}`;
    let profile = this.profiles.get(key);
    if (!profile) this.profiles.set(key, (profile = { pid, nodes: new Map(), chunks: [] }));
    return profile;
  }

  /** The tab's frames and their renderer processes: the frames tracing started
   * with, and frames committed later in those frames or beneath them. */
  scope() {
    const frames = new Set<string>(),
      processes = new Set<number>();
    for (const start of this.startFrames) {
      frames.add(start.frame);
      if (typeof start.processId === "number") processes.add(start.processId);
    }
    for (let changed = true; changed; ) {
      changed = false;
      for (const commit of this.commits) {
        if (frames.has(commit.frame) || (commit.parent && frames.has(commit.parent))) {
          if (!frames.has(commit.frame)) {
            frames.add(commit.frame);
            changed = true;
          }
          if (typeof commit.processId === "number" && !processes.has(commit.processId)) {
            processes.add(commit.processId);
            changed = true;
          }
        }
      }
    }
    const gpu = [...this.processNames].filter(([, name]) => name === "GPU Process").map(([pid]) => pid);
    // The main frame's renderer when tracing stopped: its last commit's, else the one tracing began with.
    const main = this.startFrames.find((frame) => frame.main);
    const lastCommit = main ? this.commits.filter((commit) => commit.frame === main.frame).sort((a, b) => b.ts - a.ts)[0] : undefined;
    const currentProcess = lastCommit?.processId ?? main?.processId;
    return { frames, processes, browserPid: this.browserPid, gpuPids: new Set(gpu), currentProcess };
  }

  finish(scope = this.scope()) {
    const origin = this.origin ?? (Number.isFinite(this.first) ? this.first : 0);
    const mainThreads = new Set([...this.threadNames].filter(([thread, name]) => name === "CrRendererMain" && scope.processes.has(Number(thread.split(":")[0]))).map(([thread]) => thread));
    // Self time per activity: events sorted by start, longer first, nest.
    const activities = this.activities.filter((activity) => mainThreads.has(activity.thread)).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    const open = new Map<string, Activity[]>();
    for (const activity of activities) {
      const stack = open.get(activity.thread) ?? [];
      while (stack.length && stack.at(-1)!.ts + stack.at(-1)!.dur <= activity.ts) stack.pop();
      if (stack.length) stack.at(-1)!.child += activity.dur;
      stack.push(activity);
      open.set(activity.thread, stack);
    }
    const timeMs: Record<string, number> = { scripting: 0, rendering: 0, painting: 0, loading: 0, gc: 0 };
    for (const activity of activities) timeMs[activity.category]! += Math.max(0, activity.dur - activity.child);
    let tasks = 0,
      busy = 0;
    const long: { thread: string; ts: number; dur: number }[] = [];
    for (const thread of mainThreads) {
      const task = this.tasks.get(thread);
      if (!task) continue;
      tasks += task.count;
      busy += task.busy;
      for (const entry of task.long) long.push({ thread, ...entry });
    }
    const samples = this.sampleIndexes(mainThreads);
    const end = Number.isFinite(this.last) ? this.last : origin;
    // A task Chrome never finished in the tab's current renderer: the page was
    // stuck in it when the trace stopped. A renderer the tab navigated away
    // from also leaves its last task open, so only the current one counts.
    const running = [...mainThreads]
      .filter((thread) => Number(thread.split(":")[0]) === scope.currentProcess)
      .flatMap((thread) => unmatchedBegins(this.taskBoundaries.get(thread) ?? []).map((ts) => ({ thread, ts, dur: Math.max(0, end - ts), unfinished: true })))
      // Chrome's own trace flush can leave a task open for an instant at the end.
      .filter((task) => task.dur >= LONG_TASK_MS * 1000);
    const allLong = [...long, ...running];
    const topLong = [...allLong]
      .sort((a, b) => b.dur - a.dur)
      .slice(0, TOP_LONG_TASKS)
      .sort((a, b) => a.ts - b.ts);
    const describeTask = (task: { thread: string; ts: number; dur: number; unfinished?: boolean }) => {
      const inTask = activities
        .filter((activity) => activity.thread === task.thread && activity.ts >= task.ts && activity.ts + activity.dur <= task.ts + task.dur)
        .sort((a, b) => b.dur - a.dur);
      const functions = topFunctions(
        mergeFunctionTimes(
          samples.filter((entry) => entry.thread === task.thread).map(({ index }) => index.functionTimes({ start: task.ts, end: task.ts + task.dur, pseudo: true })),
        ),
        TOP_IN_TASK,
      );
      return {
        startMs: ms(task.ts - origin),
        durationMs: ms(task.dur),
        ...(task.unfinished ? { unfinished: true, note: "Still running when the trace stopped: the page's main thread was blocked in it." } : {}),
        activities: inTask
          .slice(0, TOP_ACTIVITIES)
          .map((activity) => ({ name: activity.name, ...(activity.detail ? { detail: activity.detail } : {}), durationMs: ms(activity.dur) })),
        ...omitted("activities", inTask.length - TOP_ACTIVITIES),
        topFunctions: functions.listed,
        ...omitted("topFunctions", functions.omitted),
      };
    };
    const sampleCount = samples.reduce((sum, { index }) => sum + index.sampleCount, 0);
    const functions = topFunctions(mergeFunctionTimes(samples.map(({ index }) => index.functionTimes())), TOP_FUNCTIONS);
    return {
      durationMs: ms(end - origin),
      tabRendererProcesses: scope.processes.size,
      mainThread: {
        tasks,
        busyMs: ms(busy),
        longTasks: long.length,
        longestTaskMs: long.length ? ms(Math.max(...long.map((task) => task.dur))) : 0,
        ...(running.length ? { unfinishedTasks: running.length } : {}),
        timeMs: Object.fromEntries(Object.entries(timeMs).map(([key, value]) => [key, ms(value)])),
      },
      longTaskThresholdMs: LONG_TASK_MS,
      longTasks: topLong.map(describeTask),
      ...omitted("longTasks", allLong.length - topLong.length),
      ...this.interactions(scope.processes, activities, origin),
      cpuSamples: sampleCount,
      topFunctions: functions.listed,
      ...omitted("topFunctions", functions.omitted),
      ...(this.activitiesDropped ? { activitiesNotAnalyzed: this.activitiesDropped } : {}),
      ...(this.interactionEventsDropped ? { interactionEventsNotAnalyzed: this.interactionEventsDropped } : {}),
      notes: [
        "Times are milliseconds from the start of the trace. mainThread.timeMs is self time of main-thread trace events by DevTools category; the rest of busyMs is task overhead and other work.",
        "topFunctions come from the trace's JavaScript samples on the tab's main threads; (program) is native browser work.",
        "interactions are the clicks, taps and key presses, slowest first, measured as INP measures them from Chrome's Event Timing: latencyMs runs from the input to the next paint and is made of inputDelayMs (until the first event handler started), processingMs (until the last one ended) and presentationDelayMs (until the paint). Hover and other events outside interactions are only counted, in eventsWithoutInteraction. A trace without interactions lists eventHandlers instead: main-thread time of event handlers by DOM event type.",
        OMITTED_NOTE,
      ],
    };
  }

  /** The tab's interactions (#442): Event Timing entries grouped by
   * interaction, as DevTools' Interactions track and INP group them, slowest
   * first. A trace without any lists event handler time instead. */
  private interactions(processes: Set<number>, activities: Activity[], origin: number) {
    const groups = new Map<string, InteractionEvent[]>();
    for (const event of this.interactionEvents) {
      if (!processes.has(event.pid)) continue;
      // Interaction IDs count per document.
      const key = `${event.pid}\u0000${event.frame}\u0000${event.interactionId}`;
      const group = groups.get(key);
      if (group) group.push(event);
      else groups.set(key, [event]);
    }
    const interactions = [...groups.values()].map((events) => describeInteraction(events, origin)).sort((a, b) => b.latencyMs - a.latencyMs || a.startMs - b.startMs);
    let withoutInteraction = 0;
    for (const [pid, count] of this.eventsWithoutInteraction) if (processes.has(pid)) withoutInteraction += count;
    return {
      interactions: interactions.slice(0, TOP_INTERACTIONS),
      ...omitted("interactions", interactions.length - TOP_INTERACTIONS),
      ...(withoutInteraction ? { eventsWithoutInteraction: withoutInteraction } : {}),
      ...(interactions.length ? {} : this.eventHandlers(activities)),
    };
  }

  /** Main-thread time of DOM event handlers by event type, slowest first. */
  private eventHandlers(activities: Activity[]) {
    const handlers = new Map<string, { count: number; total: number; max: number }>();
    for (const activity of activities) {
      // Playwright dispatches its own marker events while it acts on the page.
      if (activity.name !== "EventDispatch" || !activity.detail || activity.detail.startsWith("__playwright")) continue;
      const entry = handlers.get(activity.detail) ?? { count: 0, total: 0, max: 0 };
      entry.count++;
      entry.total += activity.dur;
      entry.max = Math.max(entry.max, activity.dur);
      handlers.set(activity.detail, entry);
    }
    if (!handlers.size) return {};
    const sorted = [...handlers].sort((a, b) => b[1].max - a[1].max);
    return {
      eventHandlers: sorted
        .slice(0, TOP_EVENT_HANDLERS)
        .map(([type, entry]) => ({ type, count: entry.count, maxHandlerMs: ms(entry.max), totalHandlerMs: ms(entry.total) })),
      ...omitted("eventHandlers", sorted.length - TOP_EVENT_HANDLERS),
    };
  }

  /** CPU profiles rebuilt from the trace's JavaScript samples, for the tab's main threads. */
  private sampleIndexes(mainThreads: Set<string>) {
    const indexes: { thread: string; index: CpuProfileIndex }[] = [];
    for (const profile of this.profiles.values()) {
      const thread = `${profile.pid}:${profile.tid ?? profile.pid}`;
      if (!mainThreads.has(thread) || profile.startTime === undefined || !profile.chunks.length) continue;
      const chunks = profile.chunks.sort((a, b) => a.ts - b.ts);
      const samples = chunks.flatMap((chunk) => chunk.samples),
        deltas = chunks.flatMap((chunk) => chunk.deltas);
      let end = profile.startTime;
      for (const delta of deltas) end += delta;
      indexes.push({ thread, index: new CpuProfileIndex({ nodes: [...profile.nodes.values()], startTime: profile.startTime, endTime: end, samples, timeDeltas: deltas }) });
    }
    return indexes;
  }
}

/** Begin timestamps without a later matching end, in time order: events arrive
 * grouped by buffer, so B/E pairs are matched only once all are known. */
function unmatchedBegins(boundaries: { ts: number; begin: boolean }[]) {
  const open: number[] = [];
  for (const boundary of [...boundaries].sort((a, b) => a.ts - b.ts || (a.begin ? 1 : -1))) {
    if (boundary.begin) open.push(boundary.ts);
    else open.pop();
  }
  return open;
}

/** Chrome's sampling heap profile (`.heapprofile`, from HeapProfiler.stopSampling): a call tree of
 * allocation sites. A node's selfSize is the bytes of the sampled allocations its function made
 * there, scaled by V8 to estimate all of its allocations. */
export type HeapProfileNode = { callFrame: CpuCallFrame; selfSize: number; id: number; children?: HeapProfileNode[] };
export type HeapProfile = { head: HeapProfileNode; samples?: { size: number; nodeId: number; ordinal: number }[] };

const TOP_ALLOCATION_SITES = 15;
const TOP_ALLOCATING_CALLERS = 8;
/** Share of the sampled bytes below which an allocation site is not listed. */
const MIN_BYTES_SHARE = 0.005;

/** An allocation site's function. Parenthesized names without a URL, such as (V8 API), are native sites. */
function heapSite(node: HeapProfileNode): FunctionInfo {
  const frame = node.callFrame ?? {};
  const name = frame.functionName ?? "";
  if (!frame.url && /^\(.*\)$/.test(name)) return { key: name, name, frame };
  return { key: `${name}\u0000${frame.url ?? ""}\u0000${frame.lineNumber ?? -1}\u0000${frame.columnNumber ?? -1}`, name: name || "(anonymous)", frame };
}

/** Summary of a sampled heap profile: the sampled bytes, and the functions that allocated most of
 * them, by their own allocations (selfBytes) and with those of the functions they called (totalBytes). */
export function summarizeHeapProfile(profile: HeapProfile, options: { includeCollected: boolean }) {
  // Pre-order without recursion: deep call trees must not overflow the stack.
  const order: HeapProfileNode[] = [];
  const stack = [profile.head];
  while (stack.length) {
    const node = stack.pop()!;
    order.push(node);
    for (const child of node.children ?? []) stack.push(child);
  }
  const inclusive = new Map<HeapProfileNode, number>();
  const self = new Map<string, { info: FunctionInfo; bytes: number }>();
  let sampled = 0;
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!;
    const own = Math.max(0, node.selfSize ?? 0);
    let total = own;
    for (const child of node.children ?? []) total += inclusive.get(child) ?? 0;
    inclusive.set(node, total);
    sampled += own;
    if (!own) continue;
    const info = heapSite(node);
    const entry = self.get(info.key);
    if (entry) entry.bytes += own;
    else self.set(info.key, { info, bytes: own });
  }
  // Inclusive bytes per function, counted once per path so recursion is not counted twice.
  const totals = new Map<string, number>(),
    active = new Map<string, number>(),
    infos = new Map<string, FunctionInfo>();
  const walk: { node: HeapProfileNode; exit: boolean }[] = [{ node: profile.head, exit: false }];
  while (walk.length) {
    const { node, exit } = walk.pop()!;
    const info = heapSite(node),
      key = info.key;
    if (exit) {
      active.set(key, active.get(key)! - 1);
      continue;
    }
    infos.set(key, info);
    if (!active.get(key)) totals.set(key, (totals.get(key) ?? 0) + (inclusive.get(node) ?? 0));
    active.set(key, (active.get(key) ?? 0) + 1);
    walk.push({ node, exit: true });
    for (const child of node.children ?? []) walk.push({ node: child, exit: false });
  }
  const sites = [...self.values()].filter(({ info }) => info.key !== ROOT);
  const listed = sites
    .filter(({ bytes }) => bytes >= sampled * MIN_BYTES_SHARE)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, TOP_ALLOCATION_SITES)
    .map(({ info, bytes }) => ({
      ...describe(info),
      selfBytes: bytes,
      selfPercent: sampled > 0 ? Math.round((bytes / sampled) * 1000) / 10 : 0,
      totalBytes: totals.get(info.key) ?? bytes,
    }));
  // The JavaScript functions whose calls allocated the most, the functions they called included:
  // where an application's own code that is responsible shows, when the bytes themselves are
  // allocated by a library or a builtin it calls.
  const callers = [...totals]
    .map(([key, total]) => ({ info: infos.get(key)!, total }))
    .filter(({ info, total }) => info && info.key !== ROOT && !(!info.frame.url && /^\(.*\)$/.test(info.name)) && total >= sampled * MIN_BYTES_SHARE);
  const byTotal = callers
    .sort((a, b) => b.total - a.total)
    .slice(0, TOP_ALLOCATING_CALLERS)
    .map(({ info, total }) => ({ ...describe(info), totalBytes: total, totalPercent: sampled > 0 ? Math.round((total / sampled) * 1000) / 10 : 0 }));
  return {
    sampledBytes: sampled,
    samples: profile.samples?.length ?? 0,
    counted: options.includeCollected ? "all_allocations" : "live_at_stop",
    topAllocationSites: listed,
    ...omitted("topAllocationSites", sites.length - listed.length),
    topByTotalBytes: byTotal,
    ...omitted("topByTotalBytes", callers.length - byTotal.length),
    notes: [
      "V8 samples about one allocation per 32 KiB allocated, with the JavaScript stack that made it, and scales the samples to estimate bytes. selfBytes is what a function allocated itself, totalBytes adds what the functions it called allocated; selfPercent and totalPercent are shares of sampledBytes. topByTotalBytes lists the functions whose calls allocated the most, which names the page's own code when a library or builtin it calls does the allocating. Parenthesized sites without a URL, such as (V8 API), are allocations made outside JavaScript; other sites without a URL include builtins, evaluated code and browser automation scripts.",
      options.includeCollected
        ? "counted all_allocations: every sampled allocation of the recording, also those garbage collection freed before stop (allocation churn)."
        : "counted live_at_stop: only sampled allocations still alive when the recording stopped, the memory the page kept, where leaks show up.",
      "An Omitted count says how many entries a list left out; entries under 0.5 % of sampledBytes are never listed. The saved file has everything; DevTools' Memory panel loads it.",
    ],
  };
}
