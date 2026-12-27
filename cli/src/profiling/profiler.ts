import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { outsideCancellation } from "../runtime/cancellation";
import { RuntimeFault } from "../runtime/failures";
import type { CommandScope } from "../runtime/plugins";
import { recordedString, sourceUrl } from "../browser/diagnostic-redaction";
import { PROFILE_INPUT_LIMITS, PROFILE_RETENTION_MS, PROFILE_STOP_WAIT_MS, type ProfileType } from "../../../shared/profiling";
import { summarizeCpuProfile, summarizeHeapProfile, TraceCollector, type CpuProfile, type HeapProfile, type HeapProfileNode } from "./summary";

/**
 * browser_profile: CPU profiles, performance traces and sampled heap profiles of single tabs.
 * Ported from r5d-browser's browser-profiling.ts (cpu and trace), with type heap besides and the
 * files kept as downloads of the agent session that recorded them (ProfileFiles).
 */

/** Recording bounds besides the shared input limits. */
export const PROFILE_LIMITS = {
  /** Chrome's trace buffer; recording stops when it is full. */
  traceBufferKb: 32 * 1024,
  /** Raw trace data the runtime stores while Chrome delivers it, before the tab filter. Only essential events (ESSENTIAL_EVENTS) may use its last quarter. */
  maxCollectedTraceBytes: 256 * 1024 * 1024,
  /** The saved files. */
  maxTraceBytes: 128 * 1024 * 1024,
  maxCpuProfileBytes: 64 * 1024 * 1024,
  maxHeapProfileBytes: 64 * 1024 * 1024,
  maxActiveRecordings: 4,
  /** V8's default: about one sampled allocation per 32 KiB allocated. */
  heapSamplingIntervalBytes: 32 * 1024,
} as const;

/** Chrome DevTools Performance panel categories (as Puppeteer's tracing uses them), without screenshots. */
export const TRACE_CATEGORIES = [
  "devtools.timeline",
  "v8.execute",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "toplevel",
  "blink.console",
  "blink.user_timing",
  "latencyInfo",
  "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-v8.cpu_profiler",
] as const;

const CDP_CALL_TIMEOUT_MS = 10_000;
const CPU_COLLECT_TIMEOUT_MS = 20_000;
const TRACE_COLLECT_TIMEOUT_MS = 40_000;
/** Keys of recorded data that can hold credentials: dropped from traces. */
const DROPPED_KEYS = new Set(["headers", "requestHeaders", "responseHeaders", "cookie", "cookies", "setCookie", "postData", "requestBody", "responseBody", "body"]);
/** Browser-process events a tab's trace keeps; the rest belongs to every tab. */
const BROWSER_PROCESS_EVENTS = new Set([
  "TracingStartedInBrowser",
  "FrameCommittedInBrowser",
  "process_name",
  "process_labels",
  "process_sort_index",
  "process_uptime_seconds",
  "thread_name",
  "thread_sort_index",
]);
/**
 * V8 records one whenever a hot loop in interpreted or baseline code uses up its interrupt budget: a
 * script stuck in a loop emits tens of thousands per second and fills the file. DevTools does not
 * display them, so they are left out.
 */
const NOISE_EVENTS = new Set(["V8.BytecodeBudgetInterrupt", "V8.BytecodeBudgetInterruptWithStackCheck"]);
/**
 * Events a trace cannot be read without, besides metadata (process and thread names): the frames
 * that place the tab and the JavaScript samples. Chrome delivers events grouped by thread, the samples
 * near the end, so size limits keep room for these and drop other events instead.
 */
const ESSENTIAL_EVENTS = new Set(["TracingStartedInBrowser", "FrameCommittedInBrowser", "Profile", "ProfileChunk"]);
const ORDINARY_COLLECTED_TRACE_BYTES = (PROFILE_LIMITS.maxCollectedTraceBytes / 4) * 3;

export const PROFILE_PRIVACY =
  "The recording holds this tab's script URLs, function names, timings or allocation sizes and page-defined strings such as performance marks. URL query values, credentials and fragments are redacted and header and cookie fields removed; it holds no screenshots, request bodies or cookies. Chrome records the tab's renderer process, so another tab of the same site sharing that process can appear.";

const FILE_GUIDANCE =
  "Get the file with browser_create_download {downloadId}: a single-use link valid 60 seconds for curl --fail --output FILE URL; check its size and SHA-256. Chrome DevTools loads it (Performance panel for .cpuprofile and trace JSON, Memory panel for .heapprofile). The file is kept until retainedUntil; browser_cancel_transfer {resourceId: downloadId} discards it sooner.";

/** Where a finished recording's file goes: the data store keeps it as a download of the agent session that recorded it. */
export type ProfileFiles = {
  adopt(scope: CommandScope, source: string, file: { name: string; mimeType: string; retainUntil: number }): Promise<Record<string, unknown>>;
};

type RecordingState = "recording" | "stopping" | "completed" | "failed" | "interrupted";
type StopReason = "agent" | "max_duration" | "buffer_full";
type TraceCapture = {
  /** Open while Chrome delivers the trace; -1 once closed. */
  fd: number;
  temporary: string;
  bytes: number;
  dropped: number;
  /** JSON bytes of essential events by process, for the file's size limit. */
  essentialBytes: Map<number, number>;
  percentFull: number;
  collector: TraceCollector;
  complete: Promise<{ dataLossOccurred?: boolean }>;
};
type Recording = {
  recordingId: string;
  tabId: string;
  scope: CommandScope;
  /** The tab's Chrome: each browser session's Chrome records one trace at a time. */
  context: BrowserContext;
  type: ProfileType;
  state: RecordingState;
  startedAt: number;
  stoppedAt?: number;
  finishedAt?: number;
  maxDurationMs: number;
  samplingIntervalUs?: number;
  includeCollected?: boolean;
  stoppedBy?: StopReason;
  result?: Record<string, unknown>;
  failure?: { code: string; error: string };
  /** Files in the profiler's directory while the recording collects. The finished file moves to the data store. */
  files: string[];
  cdp?: CDPSession;
  timer?: ReturnType<typeof setTimeout>;
  finishing?: Promise<void>;
  trace?: TraceCapture;
  /** JavaScript heap use when a heap recording started (Runtime.getHeapUsage), if Chrome reported it. */
  heapUsedAtStart?: number;
};

class ProfileFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sameScope = (a: CommandScope, b: CommandScope) => a.browserId === b.browserId && a.tokenId === b.tokenId && a.sessionKey === b.sessionKey && a.instanceId === b.instanceId;

/** A refusal before anything was started or changed: definite and retry-safe. */
const refusal = (code: string, recovery: string, details?: Record<string, unknown>) => new RuntimeFault(code, recovery, true, details, true);

function withTimeout<T>(operation: Promise<T>, ms: number, code: string, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProfileFailure(code, message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Release a recording's session without waiting: a detach can wait on the page's renderer. Chrome ends the session's profiler, sampling or trace when it detaches. */
function release(cdp: CDPSession | undefined) {
  if (!cdp) return;
  try {
    void cdp.detach().catch(() => undefined);
  } catch {
    // The session already closed.
  }
}

/** Close a trace's collection file once: a reused descriptor number must never be closed. */
function closeCapture(trace: TraceCapture | undefined) {
  if (!trace || trace.fd < 0) return;
  const fd = trace.fd;
  trace.fd = -1;
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed.
  }
}

/** Redact a recorded trace event: URLs in strings lose query values, credentials and fragments; header and cookie fields are removed. */
export function sanitizeTraceEvent(event: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return value.includes(":") ? recordedString(value) : value;
    if (!value || typeof value !== "object") return value;
    if (depth > 32) return "[omitted]";
    if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (!DROPPED_KEYS.has(key)) out[key] = clean(item, depth + 1);
    return out;
  };
  return clean(event, 0) as Record<string, unknown>;
}

/** Redact the script URLs of a heap profile's call tree, without recursion. */
function redactHeapProfile(profile: HeapProfile) {
  const stack: HeapProfileNode[] = profile.head ? [profile.head] : [];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.callFrame?.url) node.callFrame.url = sourceUrl(node.callFrame.url);
    for (const child of node.children ?? []) stack.push(child);
  }
}

const EXTENSIONS: Record<ProfileType, string> = { cpu: "cpuprofile", trace: "json", heap: "heapprofile" };
const FILE_STEMS: Record<ProfileType, string> = { cpu: "cpu-profile", trace: "trace", heap: "heap-profile" };

/**
 * CPU profiles, traces and sampled heap profiles of single tabs. A recording in progress ends when
 * its tab closes or is handed to the user, when its agent session ends and when the runtime
 * disconnects; a finished recording's result stays available to its agent session for
 * PROFILE_RETENTION_MS, its file as a download of that session (ProfileFiles).
 */
export class BrowserProfiler {
  private readonly recordings = new Map<string, Recording>();

  constructor(
    private readonly directory: string,
    private readonly files: ProfileFiles,
  ) {}

  static capabilities() {
    return {
      supported: true,
      modes: ["start", "stop", "status"],
      types: ["cpu", "trace", "heap"],
      durationMs: { default: PROFILE_INPUT_LIMITS.defaultDurationMs, min: PROFILE_INPUT_LIMITS.minDurationMs, max: PROFILE_INPUT_LIMITS.maxDurationMs },
      samplingIntervalUs: {
        default: PROFILE_INPUT_LIMITS.defaultSamplingIntervalUs,
        min: PROFILE_INPUT_LIMITS.minSamplingIntervalUs,
        max: PROFILE_INPUT_LIMITS.maxSamplingIntervalUs,
      },
      heapSamplingIntervalBytes: PROFILE_LIMITS.heapSamplingIntervalBytes,
      traceCategories: [...TRACE_CATEGORIES],
      maxFileBytes: { cpu: PROFILE_LIMITS.maxCpuProfileBytes, trace: PROFILE_LIMITS.maxTraceBytes, heap: PROFILE_LIMITS.maxHeapProfileBytes },
      resultRetentionMs: PROFILE_RETENTION_MS,
      stopWaitMs: PROFILE_STOP_WAIT_MS,
      concurrency: `One recording per tab, at most ${PROFILE_LIMITS.maxActiveRecordings} at once, and one trace at a time in each browser session's Chrome.`,
      throttling: "none",
    };
  }

  private prune() {
    const now = Date.now();
    for (const [id, recording] of this.recordings)
      if (recording.finishedAt !== undefined && now - recording.finishedAt > PROFILE_RETENTION_MS) {
        this.removeFiles(recording);
        this.recordings.delete(id);
      }
  }

  private removeFiles(recording: Recording) {
    closeCapture(recording.trace);
    for (const name of recording.files) fs.rmSync(path.join(this.directory, name), { force: true });
    recording.files = [];
  }

  private active(recording: Recording) {
    return recording.state === "recording" || recording.state === "stopping";
  }

  private describe(recording: Recording) {
    const end = recording.stoppedAt ?? (this.active(recording) ? Date.now() : (recording.finishedAt ?? Date.now()));
    return {
      recordingId: recording.recordingId,
      type: recording.type,
      state: recording.state,
      startedAt: new Date(recording.startedAt).toISOString(),
      ...(recording.stoppedAt ? { stoppedAt: new Date(recording.stoppedAt).toISOString() } : {}),
      elapsedMs: Math.max(0, end - recording.startedAt),
      maxDurationMs: recording.maxDurationMs,
      ...(recording.state === "recording" ? { autoStopAt: new Date(recording.startedAt + recording.maxDurationMs).toISOString() } : {}),
      ...(recording.stoppedBy ? { stoppedBy: recording.stoppedBy } : {}),
      settings:
        recording.type === "cpu"
          ? { samplingIntervalUs: recording.samplingIntervalUs, throttling: "none" }
          : recording.type === "heap"
            ? { samplingIntervalBytes: PROFILE_LIMITS.heapSamplingIntervalBytes, includeCollected: !!recording.includeCollected }
            : { categories: [...TRACE_CATEGORIES], bufferKb: PROFILE_LIMITS.traceBufferKb, recordMode: "recordUntilFull", throttling: "none" },
      ...(recording.trace && recording.state === "recording" ? { traceBufferPercentFull: Math.round(recording.trace.percentFull * 1000) / 10 } : {}),
      ...(recording.failure ? recording.failure : {}),
    };
  }

  /** The recording a stop or status call means: the named one on this tab, or the latest one this agent session started on it. */
  private find(tabId: string, scope: CommandScope, recordingId?: string) {
    if (recordingId !== undefined) {
      const recording = this.recordings.get(recordingId);
      return recording?.tabId === tabId ? recording : undefined;
    }
    return [...this.recordings.values()].filter((recording) => recording.tabId === tabId && sameScope(recording.scope, scope)).sort((a, b) => b.startedAt - a.startedAt)[0];
  }

  private located(tabId: string, scope: CommandScope, recordingId?: string) {
    this.prune();
    const recording = this.find(tabId, scope, recordingId);
    if (!recording)
      throw refusal(
        "recording_not_found",
        recordingId
          ? "Pass the recordingId that browser_profile start returned for this tab. A finished recording's result is kept for 30 minutes, until its agent session ends or the runtime disconnects."
          : "Start a recording with browser_profile {mode: \"start\"} first. A finished recording's result is kept for 30 minutes, until its agent session ends or the runtime disconnects.",
      );
    if (!sameScope(recording.scope, scope))
      throw refusal("recording_owned_by_another_session", "Only the agent session that started a recording can stop it or read its result. Start a recording of your own.");
    return recording;
  }

  status(tabId: string, scope: CommandScope, recordingId?: string) {
    this.prune();
    const recording = recordingId === undefined ? this.find(tabId, scope) : this.located(tabId, scope, recordingId);
    const other = [...this.recordings.values()].find((entry) => entry.tabId === tabId && this.active(entry) && entry !== recording);
    return {
      recording: recording ? this.describe(recording) : null,
      ...(recording?.state === "completed" ? { resultAvailable: true, next: "Call browser_profile {mode: \"stop\"} to read the result and the file again." } : {}),
      ...(other ? { otherActiveRecording: sameScope(other.scope, scope) ? this.describe(other) : { ownedByAnotherSession: true, type: other.type } } : {}),
    };
  }

  async start(input: { tabId: string; type: ProfileType; samplingIntervalUs?: number; includeCollected?: boolean; maxDurationMs?: number }, page: Page, scope: CommandScope): Promise<Record<string, unknown>> {
    this.prune();
    const active = [...this.recordings.values()].filter((recording) => this.active(recording));
    const sameTab = active.find((recording) => recording.tabId === input.tabId);
    if (sameTab)
      throw refusal("recording_active", "Stop that recording first with browser_profile {mode: \"stop\"}, or wait until it stops by itself at autoStopAt.", {
        activeRecording: sameScope(sameTab.scope, scope) ? this.describe(sameTab) : { ownedByAnotherSession: true, type: sameTab.type },
      });
    if (active.length >= PROFILE_LIMITS.maxActiveRecordings)
      throw refusal("too_many_recordings", `At most ${PROFILE_LIMITS.maxActiveRecordings} recordings run at once in this browser. Stop one first.`);
    const context = page.context();
    if (input.type === "trace" && active.some((recording) => recording.type === "trace" && recording.context === context))
      throw refusal("trace_in_progress", "Chrome records one trace at a time, and another tab of this browser is being traced. Stop that trace first, or record a CPU profile.");
    const recording: Recording = {
      recordingId: randomUUID(),
      tabId: input.tabId,
      scope: { ...scope },
      context,
      type: input.type,
      state: "recording",
      startedAt: Date.now(),
      maxDurationMs: input.maxDurationMs ?? PROFILE_INPUT_LIMITS.defaultDurationMs,
      samplingIntervalUs: input.type === "cpu" ? (input.samplingIntervalUs ?? PROFILE_INPUT_LIMITS.defaultSamplingIntervalUs) : undefined,
      includeCollected: input.type === "heap" ? input.includeCollected === true : undefined,
      files: [],
    };
    // Reserved before any await: a concurrent start sees it.
    this.recordings.set(recording.recordingId, recording);
    try {
      // A session of its own: a recording never shares the tab's other sessions.
      recording.cdp = await withTimeout(context.newCDPSession(page), CDP_CALL_TIMEOUT_MS, "profile_start_failed", "Chrome did not open a session for this tab in time.");
      if (recording.type === "cpu") await this.startCpu(recording);
      else if (recording.type === "heap") await this.startHeap(recording);
      else await this.startTrace(recording);
      recording.startedAt = Date.now();
    } catch (error) {
      this.recordings.delete(recording.recordingId);
      this.removeFiles(recording);
      release(recording.cdp);
      const message = error instanceof Error ? error.message : String(error);
      if (/already been started|already started/i.test(message))
        throw refusal("trace_in_progress", "Chrome is already recording a trace, possibly in DevTools' Performance panel. Stop it first, or record a CPU profile.");
      throw new RuntimeFault(
        error instanceof ProfileFailure ? error.code : "profile_start_failed",
        `${error instanceof ProfileFailure ? error.message : "Chrome refused to start recording."} No recording is running; the page was not changed. Try again, or record another type.`,
        false,
        undefined,
        true,
      );
    }
    // The automatic stop belongs to no operation: cancelling the start must not cut it short.
    void outsideCancellation(async () => {
      recording.timer = setTimeout(() => void this.finish(recording, "max_duration"), recording.maxDurationMs);
      recording.timer.unref?.();
    });
    return {
      started: true,
      recording: this.describe(recording),
      next: "Use the tab with the other browser tools, then call browser_profile {mode: \"stop\"}. The recording stops by itself at autoStopAt; stop then returns what it recorded.",
    };
  }

  private async startCpu(recording: Recording) {
    const cdp = recording.cdp!;
    await withTimeout(
      (async () => {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.setSamplingInterval", { interval: recording.samplingIntervalUs! });
        await cdp.send("Profiler.start");
      })(),
      CDP_CALL_TIMEOUT_MS,
      "profile_start_failed",
      "The tab's renderer did not start the CPU profiler in time, for example because a script blocks it. A trace can record such a tab.",
    );
  }

  private async startHeap(recording: Recording) {
    const cdp = recording.cdp!;
    await withTimeout(
      (async () => {
        await cdp.send("HeapProfiler.enable");
        recording.heapUsedAtStart = await heapUsed(cdp);
        await cdp.send("HeapProfiler.startSampling", {
          samplingInterval: PROFILE_LIMITS.heapSamplingIntervalBytes,
          ...(recording.includeCollected ? { includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true } : {}),
        });
      })(),
      CDP_CALL_TIMEOUT_MS,
      "profile_start_failed",
      "The tab's renderer did not start heap sampling in time, for example because a script blocks it.",
    );
  }

  private async startTrace(recording: Recording) {
    const cdp = recording.cdp!;
    const temporary = `${recording.recordingId}.collecting`;
    const fd = fs.openSync(path.join(this.directory, temporary), "wx", 0o600);
    recording.files.push(temporary);
    const complete = new Promise<{ dataLossOccurred?: boolean }>((resolve) => cdp.once("Tracing.tracingComplete", (event) => resolve(event)));
    const trace: TraceCapture = { fd, temporary, bytes: 0, dropped: 0, essentialBytes: new Map(), percentFull: 0, collector: new TraceCollector(), complete };
    recording.trace = trace;
    cdp.on("Tracing.dataCollected", ({ value }) => {
      if (recording.trace !== trace || trace.fd < 0) return;
      let chunk = "";
      for (const raw of value) {
        const name = (raw as { name?: unknown }).name;
        if (typeof name === "string" && NOISE_EVENTS.has(name)) continue;
        const event = sanitizeTraceEvent(raw as Record<string, unknown>);
        trace.collector.observe(event);
        const pid = typeof event.pid === "number" ? event.pid : undefined;
        const essential = event.ph === "M" || ESSENTIAL_EVENTS.has(String(event.name));
        // Prefixed with what the tab filter needs, so that it never parses again.
        const frame = event.name === "FrameCommittedInBrowser" ? String((event.args as any)?.data?.frame ?? "") : "";
        const json = JSON.stringify(event);
        const line = `${pid ?? ""}\t${String(event.name ?? "").replace(/[\t\n]/g, " ")}\t${frame}\t${essential ? "1" : ""}\t${json}\n`;
        if (trace.bytes + line.length > (essential ? PROFILE_LIMITS.maxCollectedTraceBytes : ORDINARY_COLLECTED_TRACE_BYTES)) {
          trace.dropped++;
          continue;
        }
        trace.bytes += line.length;
        // The event and its separator in the saved file.
        if (essential && pid !== undefined) trace.essentialBytes.set(pid, (trace.essentialBytes.get(pid) ?? 0) + json.length + 2);
        chunk += line;
      }
      try {
        if (chunk) fs.writeSync(trace.fd, chunk);
      } catch {
        trace.dropped += value.length;
      }
    });
    cdp.on("Tracing.bufferUsage", (usage) => {
      trace.percentFull = usage.percentFull ?? usage.value ?? trace.percentFull;
      // Chrome stops recording into a full buffer: stop now rather than at the time limit.
      if (trace.percentFull >= 0.98 && recording.state === "recording") void this.finish(recording, "buffer_full");
    });
    await withTimeout(
      cdp.send("Tracing.start", {
        transferMode: "ReportEvents",
        bufferUsageReportingInterval: 1000,
        traceConfig: {
          recordMode: "recordUntilFull",
          traceBufferSizeInKb: PROFILE_LIMITS.traceBufferKb,
          includedCategories: [...TRACE_CATEGORIES],
          excludedCategories: ["*"],
        },
      }),
      CDP_CALL_TIMEOUT_MS,
      "profile_start_failed",
      "Chrome did not start tracing in time.",
    );
  }

  async stop(tabId: string, scope: CommandScope, recordingId?: string): Promise<Record<string, unknown>> {
    const recording = this.located(tabId, scope, recordingId);
    // Wait for collection for a bounded time: the runtime runs one operation at a time. A slow
    // collection continues, and a later stop or status reports it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const collected = await Promise.race([
      this.finish(recording, "agent").then(() => true),
      new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), PROFILE_STOP_WAIT_MS))),
    ]).finally(() => clearTimeout(timer));
    if (!collected)
      return {
        stopped: false,
        collecting: true,
        code: "collection_in_progress",
        recording: this.describe(recording),
        next: "Chrome is still delivering this recording. Call browser_profile {mode: \"stop\"} again in a few seconds; collection continues meanwhile.",
      };
    if (recording.state === "completed" && recording.result) return { stopped: true, recording: this.describe(recording), ...recording.result };
    throw new RuntimeFault(
      recording.failure?.code ?? "profile_collection_failed",
      "Nothing was saved and the page was not changed. Start a new recording if you still need one; a recording interrupted by its tab closing, its agent session ending or the runtime disconnecting cannot be recovered.",
      false,
      { recording: this.describe(recording) },
      true,
    );
  }

  /**
   * Stop and collect once, whoever asks first: an agent, the time limit or a full trace buffer; a
   * later stop returns the same result. Collection belongs to no operation, so cancelling the stop
   * does not cut it short.
   */
  private finish(recording: Recording, reason: StopReason): Promise<void> {
    if (recording.finishing) return recording.finishing;
    if (recording.state !== "recording") return Promise.resolve();
    recording.state = "stopping";
    recording.stoppedBy = reason;
    clearTimeout(recording.timer);
    recording.finishing = outsideCancellation(async () => {
      try {
        const result = recording.type === "cpu" ? await this.collectCpu(recording) : recording.type === "heap" ? await this.collectHeap(recording) : await this.collectTrace(recording);
        if (recording.state !== "stopping") return; // Interrupted meanwhile.
        recording.result = result;
        recording.state = "completed";
      } catch (error) {
        if (recording.state !== "stopping") return;
        recording.state = "failed";
        recording.failure =
          error instanceof ProfileFailure
            ? { code: error.code, error: error.message }
            : { code: "profile_collection_failed", error: "Chrome did not return the recorded data; nothing was saved." };
        this.removeFiles(recording);
      } finally {
        recording.stoppedAt ??= Date.now();
        recording.finishedAt = Date.now();
        release(recording.cdp);
        recording.cdp = undefined;
        recording.trace = undefined;
      }
    });
    return recording.finishing;
  }

  /** Hand a finished file in the profiler's directory to the data store; the result's file, or why there is none. */
  private async keep(recording: Recording, stored: string): Promise<{ file: Record<string, unknown> } | { fileError: string }> {
    const stamp = new Date(recording.startedAt).toISOString().replace(/[:.]/g, "-");
    const name = `${FILE_STEMS[recording.type]}-${stamp}.${EXTENSIONS[recording.type]}`;
    try {
      const meta = await this.files.adopt(recording.scope, path.join(this.directory, stored), {
        name,
        mimeType: "application/json",
        retainUntil: Date.now() + PROFILE_RETENTION_MS,
      });
      return {
        file: {
          downloadId: meta.downloadId,
          name: meta.name ?? name,
          size: meta.size,
          sha256: meta.sha256,
          mimeType: "application/json",
          retainedUntil: typeof meta.expiresAt === "number" ? new Date(meta.expiresAt).toISOString() : undefined,
          retrieval: { tool: "browser_create_download", arguments: { downloadId: meta.downloadId } },
          guidance: FILE_GUIDANCE,
        },
      };
    } catch (error) {
      return {
        fileError:
          error instanceof RuntimeFault && error.code === "file_quota_exceeded"
            ? "The file was not kept: this agent session's or the browser's retained files (downloads and recordings) would exceed their limit. Fetch or cancel earlier files (browser_cancel_transfer {resourceId: downloadId}), then record again; the summary below is complete."
            : "The file could not be kept on the browser host; the summary below is complete. Record again if you need the file.",
      };
    } finally {
      fs.rmSync(path.join(this.directory, stored), { force: true });
      recording.files = recording.files.filter((file) => file !== stored);
    }
  }

  /** Write a recording's JSON to the profiler's directory, when it fits, and keep it as a file. */
  private async keepJson(recording: Recording, json: string, maxBytes: number, tooLarge: string) {
    const bytes = Buffer.byteLength(json);
    if (bytes > maxBytes) return { bytes, kept: { fileError: tooLarge } };
    const stored = `${recording.recordingId}.${EXTENSIONS[recording.type]}`;
    recording.files.push(stored);
    fs.writeFileSync(path.join(this.directory, stored), json, { mode: 0o600, flag: "wx" });
    return { bytes, kept: await this.keep(recording, stored) };
  }

  private async collectCpu(recording: Recording) {
    const stoppedAt = Date.now();
    const { profile } = (await withTimeout(
      recording.cdp!.send("Profiler.stop"),
      CPU_COLLECT_TIMEOUT_MS,
      "profile_collection_failed",
      "The tab's renderer did not return the CPU profile in time, for example because a script blocks it; nothing was saved.",
    )) as { profile: CpuProfile };
    recording.stoppedAt = stoppedAt;
    for (const node of profile.nodes) if (node.callFrame?.url) node.callFrame.url = sourceUrl(node.callFrame.url);
    const summary = summarizeCpuProfile(profile);
    const { bytes, kept } = await this.keepJson(
      recording,
      JSON.stringify(profile),
      PROFILE_LIMITS.maxCpuProfileBytes,
      `The profile has more than ${PROFILE_LIMITS.maxCpuProfileBytes} bytes and was not saved. Record a shorter span or a larger samplingIntervalUs; the summary below is complete.`,
    );
    const recordedMs = (profile.endTime - profile.startTime) / 1000,
      requestedMs = stoppedAt - recording.startedAt;
    // V8 profiles one renderer process: moving to another (a navigation or reload can do that) restarts the profile there.
    const restarted = requestedMs - recordedMs > Math.max(500, requestedMs * 0.1);
    return {
      ...kept,
      data: { bytes, samples: profile.samples?.length ?? 0, nodes: profile.nodes.length, truncated: "fileError" in kept },
      coverage: {
        recordedMs: Math.round(recordedMs),
        requestedMs,
        complete: !restarted,
        ...(restarted
          ? {
              note: "Chrome restarted CPU profiling when the tab moved to another renderer process, for example after a navigation or reload: the profile covers only the time after that. Record a trace to keep earlier documents.",
            }
          : {}),
      },
      summary,
      privacy: PROFILE_PRIVACY,
      untrusted: true,
    };
  }

  private async collectHeap(recording: Recording) {
    const stoppedAt = Date.now();
    const cdp = recording.cdp!;
    const { profile } = (await withTimeout(
      cdp.send("HeapProfiler.stopSampling"),
      CPU_COLLECT_TIMEOUT_MS,
      "profile_collection_failed",
      "The tab's renderer did not return the heap profile in time, for example because a script blocks it; nothing was saved.",
    )) as { profile: HeapProfile };
    recording.stoppedAt = stoppedAt;
    const heapUsedAtStop = await heapUsed(cdp);
    redactHeapProfile(profile);
    const summary = summarizeHeapProfile(profile, { includeCollected: !!recording.includeCollected });
    const { bytes, kept } = await this.keepJson(
      recording,
      JSON.stringify(profile),
      PROFILE_LIMITS.maxHeapProfileBytes,
      `The heap profile has more than ${PROFILE_LIMITS.maxHeapProfileBytes} bytes and was not saved; the summary below is complete. Record a shorter span.`,
    );
    return {
      ...kept,
      data: { bytes, samples: profile.samples?.length ?? 0, truncated: "fileError" in kept },
      heapUsedBytes: {
        ...(recording.heapUsedAtStart !== undefined ? { atStart: recording.heapUsedAtStart } : {}),
        ...(heapUsedAtStop !== undefined ? { atStop: heapUsedAtStop } : {}),
        note: "The renderer process's JavaScript heap in use, live and garbage alike; a same-site tab sharing the process counts too. browser_performance_metrics with gc: true counts only reachable objects.",
      },
      coverage: {
        requestedMs: stoppedAt - recording.startedAt,
        note: "A navigation that moves the tab to another renderer process restarts sampling there: the profile then covers only the time after it.",
      },
      summary,
      privacy: PROFILE_PRIVACY,
      untrusted: true,
    };
  }

  private async collectTrace(recording: Recording) {
    const trace = recording.trace!;
    const stoppedAt = Date.now();
    await withTimeout(recording.cdp!.send("Tracing.end"), CDP_CALL_TIMEOUT_MS, "profile_collection_failed", "Chrome did not end the trace in time; nothing was saved.");
    recording.stoppedAt = stoppedAt;
    const { dataLossOccurred } = await withTimeout(trace.complete, TRACE_COLLECT_TIMEOUT_MS, "profile_collection_failed", "Chrome did not deliver the trace in time; nothing was saved.");
    closeCapture(trace);
    const scope = trace.collector.scope();
    if (!scope.processes.size)
      throw new ProfileFailure("trace_tab_unidentified", "Chrome's trace did not identify this tab's renderer process, so it could not be limited to this tab; nothing was saved.");
    const summary = trace.collector.finish(scope);
    const stored = `${recording.recordingId}.json`;
    recording.files.push(stored);
    const written = await this.writeTabTrace(path.join(this.directory, trace.temporary), path.join(this.directory, stored), scope, trace.essentialBytes, recording);
    fs.rmSync(path.join(this.directory, trace.temporary), { force: true });
    recording.files = recording.files.filter((name) => name !== trace.temporary);
    const kept = await this.keep(recording, stored);
    const bufferFull = !!dataLossOccurred || recording.stoppedBy === "buffer_full";
    const dropped = trace.dropped + written.dropped;
    return {
      ...kept,
      data: {
        bytes: written.bytes,
        events: written.events,
        otherTabEventsRemoved: written.removed,
        truncated: bufferFull || dropped > 0,
        ...(bufferFull || dropped
          ? {
              truncation: {
                ...(bufferFull ? { chromeBufferFull: true } : {}),
                ...(dropped ? { eventsDropped: dropped } : {}),
                note: "The trace is incomplete: Chrome's trace buffer filled, or the file reached its size limit. Record a shorter span.",
              },
            }
          : {}),
      },
      summary,
      privacy: PROFILE_PRIVACY,
      untrusted: true,
    };
  }

  /**
   * Keep the tab's renderer processes, the GPU process and the browser-process events that describe
   * this tab. Chrome records other tabs' renderers and browser-wide activity too; those are removed.
   * At the size limit other events give way to the kept processes' essential events.
   */
  private async writeTabTrace(source: string, target: string, scope: ReturnType<TraceCollector["scope"]>, essentialBytes: Map<number, number>, recording: Recording) {
    let reserve = 0;
    for (const [pid, size] of essentialBytes) if (scope.processes.has(pid) || scope.gpuPids.has(pid) || pid === scope.browserPid) reserve += size;
    const trailer = `\n],"metadata":${JSON.stringify({
      source: "browser-mcp",
      recordingId: recording.recordingId,
      categories: TRACE_CATEGORIES,
      scope: "One tab: its renderer processes, the GPU process and this tab's browser-process events.",
      omitted: "V8.BytecodeBudgetInterrupt events, which a script in a hot loop records tens of thousands of times per second.",
      redaction: "URL query values, credentials and fragments are redacted; header and cookie fields are removed.",
    })}}\n`;
    const out = fs.openSync(target, "wx", 0o600);
    let bytes = 0,
      events = 0,
      removed = 0,
      dropped = 0,
      pending = "";
    const write = (text: string) => {
      bytes += Buffer.byteLength(text);
      pending += text;
      if (pending.length > 1 << 20) {
        fs.writeSync(out, pending);
        pending = "";
      }
    };
    try {
      write('{"traceEvents":[\n');
      const lines = readline.createInterface({ input: fs.createReadStream(source, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        const first = line.indexOf("\t"),
          second = line.indexOf("\t", first + 1),
          third = line.indexOf("\t", second + 1),
          fourth = line.indexOf("\t", third + 1);
        if (first < 0 || second < 0 || third < 0 || fourth < 0) continue;
        const pid = line.slice(0, first) === "" ? NaN : Number(line.slice(0, first)),
          name = line.slice(first + 1, second),
          frame = line.slice(second + 1, third),
          essential = line.slice(third + 1, fourth) === "1";
        const tabProcess = scope.processes.has(pid) || scope.gpuPids.has(pid),
          browserProcess = pid === scope.browserPid;
        // The event and its separator, as counted in essentialBytes.
        const size = line.length - fourth + 1;
        if (essential && (tabProcess || browserProcess)) reserve -= size;
        const keep = tabProcess || (browserProcess && BROWSER_PROCESS_EVENTS.has(name) && (name !== "FrameCommittedInBrowser" || scope.frames.has(frame)));
        if (!keep) {
          removed++;
          continue;
        }
        if (bytes + size + (essential ? 0 : Math.max(0, reserve)) + trailer.length > PROFILE_LIMITS.maxTraceBytes) {
          dropped++;
          continue;
        }
        write(`${events ? ",\n" : ""}${line.slice(fourth + 1)}`);
        events++;
      }
      write(trailer);
      if (pending) fs.writeSync(out, pending);
    } finally {
      fs.closeSync(out);
    }
    return { bytes, events, removed, dropped };
  }

  private interrupt(recording: Recording, code: string, error: string) {
    if (!this.active(recording)) return;
    clearTimeout(recording.timer);
    const cdp = recording.cdp;
    recording.state = "interrupted";
    recording.failure = { code, error };
    recording.stoppedAt ??= Date.now();
    recording.finishedAt = Date.now();
    this.removeFiles(recording);
    recording.cdp = undefined;
    recording.trace = undefined;
    release(cdp);
  }

  /** The tab closed: Chrome ended its recording with it. */
  tabClosed(tabId: string) {
    for (const recording of this.recordings.values())
      if (recording.tabId === tabId) this.interrupt(recording, "tab_closed", "The tab closed while recording; Chrome discarded the recording and nothing was saved.");
  }

  /** The agent session handed the tab to the user: its recordings there stop, so the user's own use is not recorded. */
  tabHandedOff(tabId: string, scope: CommandScope) {
    for (const recording of this.recordings.values())
      if (recording.tabId === tabId && sameScope(recording.scope, scope))
        this.interrupt(recording, "tab_handed_off", "The tab was handed to the user while recording, so the recording stopped and nothing was saved.");
  }

  /** The agent session ended: its recordings stop and their results go, as its files do. */
  sessionEnded(scope: CommandScope) {
    for (const [id, recording] of this.recordings)
      if (sameScope(recording.scope, scope)) {
        this.interrupt(recording, "session_ended", "The agent session ended while recording; nothing was saved.");
        this.removeFiles(recording);
        this.recordings.delete(id);
      }
  }

  /** The runtime disconnected, which ends every agent session's work and files: every recording stops and every result goes. */
  disconnected() {
    for (const [id, recording] of this.recordings) {
      this.interrupt(recording, "runtime_disconnected", "The runtime disconnected while recording; nothing was saved.");
      this.removeFiles(recording);
      this.recordings.delete(id);
    }
  }
}

/** The renderer's JavaScript heap in use, in bytes, or undefined when Chrome does not say. */
async function heapUsed(cdp: CDPSession): Promise<number | undefined> {
  try {
    const usage = (await withTimeout(cdp.send("Runtime.getHeapUsage"), 2_000, "heap_usage_unavailable", "")) as { usedSize?: number };
    return typeof usage.usedSize === "number" ? Math.round(usage.usedSize) : undefined;
  } catch {
    return undefined;
  }
}
