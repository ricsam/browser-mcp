import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { RuntimeFault } from "../runtime/failures";
type Tool = {
  name: string;
  description: string;
  frameId: string;
  inputSchema?: Record<string, string>;
  annotations?: { readOnly?: boolean; untrustedContent?: boolean; autosubmit?: boolean };
};
const frameTree = (cdp: CDPSession) => cdp.send("Page.getFrameTree");
type FrameTree = Awaited<ReturnType<typeof frameTree>>["frameTree"];
type Response = { invocationId: string; status: "Completed" | "Canceled" | "Error"; output?: unknown; errorText?: string; exception?: { description?: string } };

type Registered = { id: string; tool: Tool; loaderId: string; origin: string };
/** How long a call by name waits for the page to register a tool of that name, when none is registered yet. */
const NAME_REGISTRATION_WAIT_MS = 1_000;
/**
 * Chrome's WebMCP.enable reports the tools the main document registered so far, but never those a
 * child frame registered before it (!785): only registrations after it arrive, from every frame.
 * Constant text for results that may lack such tools.
 */
const FRAMES_LOADED_BEFORE_WATCHING =
  'Frames of this document loaded before the runtime began watching the tab, and Chrome does not report the WebMCP tools they registered before that: such tools are missing here. Reloading the tab (browser_history {direction: "reload"}) lists them.';
/**
 * A tool that cannot be invoked as asked (!737): the runtime refused before invoking anything,
 * so the call definitely did not happen and is retry-safe. Recovery texts are constant; names
 * and origins the page registered are page data in details.
 */
const refusal = (code: string, recovery: string, details?: Record<string, unknown>) => new RuntimeFault(code, recovery, true, details, true);
const STALE_RECOVERY =
  "Call the tool by its name, which is resolved in the tab's current document, or take a current toolId from browser_webmcp_list. Nothing was invoked.";
/** Only Chrome's WebMCP protocol is used. Site tools, annotations and output are
 * untrusted data, never permission grants. No page polyfills or global shims. */
export class BrowserWebMCP {
  private connection?: Promise<boolean>;
  private cdp?: CDPSession;
  private tools = new Map<string, Registered>();
  private frames = new Map<string, { loaderId: string; origin: string }>();
  private responses = new Map<string, (value: Response) => void>();
  /** Notified when the page registers tools, for a call by name that waits for one. */
  private registered = new Set<() => void>();
  /** Whether the site annotated the invoked tool readOnly, by invocationId, until execute() asks once. */
  private annotations = new Map<string, boolean>();
  /** Child frames whose document loaded before WebMCP.enable: tools they registered then are unknown (!785). */
  private unwatched = new Set<string>();
  constructor(
    private context: BrowserContext,
    private page: Page,
  ) {
    page.once("close", () => {
      this.tools.clear();
      this.frames.clear();
      this.unwatched.clear();
      for (const [invocationId, callback] of this.responses) callback({ invocationId, status: "Canceled" });
      this.responses.clear();
    });
  }
  /**
   * Start watching the page's WebMCP registrations, so that every frame of the documents it loads
   * from then on reports its tools (!785). The call that starts it waits at most waitMs for Chrome to
   * confirm; it goes on regardless, and later calls return at once. The runtime watches the tabs an
   * agent opens or uses, not every tab: each watched tab holds one more CDP session.
   */
  async watch(waitMs: number): Promise<void> {
    if (this.connection) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.connect(), new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }
  private async connect() {
    return (this.connection ??= (async () => {
      let cdp: CDPSession | undefined;
      let enabling = false;
      try {
        cdp = await this.context.newCDPSession(this.page);
        this.cdp = cdp;
        const remember = (frame: FrameTree["frame"]) => {
          let origin = "null";
          try {
            origin = new URL(frame.url).origin;
          } catch {}
          this.frames.set(frame.id, { loaderId: frame.loaderId, origin });
        };
        cdp.on("Page.frameNavigated", ({ frame }) => {
          if (!frame.parentId) {
            // A new document: every frame it loads registers its tools after WebMCP.enable.
            this.tools.clear();
            this.frames.clear();
            this.unwatched.clear();
          } else {
            for (const [id, entry] of this.tools) if (entry.tool.frameId === frame.id) this.tools.delete(id);
            this.unwatched.delete(frame.id);
          }
          remember(frame);
        });
        cdp.on("Page.frameDetached", ({ frameId }) => {
          this.frames.delete(frameId);
          this.unwatched.delete(frameId);
          for (const [id, entry] of this.tools) if (entry.tool.frameId === frameId) this.tools.delete(id);
        });
        await cdp.send("Page.enable");
        const tree = await cdp.send("Page.getFrameTree");
        const visit = (t: FrameTree) => {
          remember(t.frame);
          for (const child of t.childFrames ?? []) visit(child);
        };
        visit(tree.frameTree);
        cdp.on("WebMCP.toolsAdded", ({ tools }) => {
          for (const tool of tools) {
            for (const [id, entry] of this.tools)
              if (entry.tool.frameId === tool.frameId && entry.tool.name === tool.name) this.tools.delete(id);
            const frame = this.frames.get(tool.frameId);
            if (!frame || this.tools.size >= 100 || JSON.stringify(tool.inputSchema ?? {}).length > 50000) continue;
            const id = crypto.randomUUID();
            this.tools.set(id, { id, tool, ...frame });
          }
          for (const notify of this.registered) notify();
        });
        cdp.on("WebMCP.toolsRemoved", ({ tools }) => {
          for (const tool of tools)
            for (const [id, entry] of this.tools)
              if (entry.tool.frameId === tool.frameId && entry.tool.name === tool.name) this.tools.delete(id);
        });
        cdp.on("WebMCP.toolResponded", (value) => this.responses.get(value.invocationId)?.(value));
        enabling = true;
        await cdp.send("WebMCP.enable");
        // The child frames present now loaded their documents before this: Chrome never reports what
        // they registered then (!785). Each frame's next document is watched.
        for (const id of this.frames.keys()) if (id !== tree.frameTree.frame.id) this.unwatched.add(id);
        return true;
      } catch (error) {
        await cdp?.detach().catch(() => undefined);
        this.cdp = undefined;
        this.tools.clear();
        this.frames.clear();
        // A Chrome without the WebMCP domain stays unsupported; a tab that was navigating or
        // closing when this failed is watched again on its next use.
        const missing = enabling && /wasn't found|not found|unknown method/i.test(error instanceof Error ? error.message : "");
        if (!missing) this.connection = undefined;
        return false;
      }
    })());
  }
  async list() {
    const supported = await this.connect();
    let remaining = 60000;
    const tools = [...this.tools.values()].flatMap(({ id, tool, origin, loaderId }) => {
      const value = {
        toolId: id,
        name: tool.name,
        description: tool.description.slice(0, 5000),
        inputSchema: tool.inputSchema ?? {},
        annotations: tool.annotations,
        origin,
        documentId: loaderId,
        frameId: tool.frameId,
      };
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (bytes > remaining) return [];
      remaining -= bytes;
      return [value];
    });
    return {
      supported,
      siteSupported: this.tools.size > 0,
      untrusted: true,
      fallback: supported ? undefined : "Use ordinary browser observation and input tools.",
      tools,
      total: this.tools.size,
      truncated: tools.length !== this.tools.size,
      ...(this.unwatched.size ? { frameToolsMayBeMissing: true, note: FRAMES_LOADED_BEFORE_WATCHING } : {}),
    };
  }
  private named(name: string) {
    return [...this.tools.values()].filter((entry) => entry.tool.name === name);
  }
  /** Tools a page registers while it loads can arrive just after a navigation: wait briefly for one of this name. */
  private async waitForName(name: string, ms: number) {
    if (this.named(name).length) return;
    let notify = () => {};
    const arrived = new Promise<void>((resolve) => {
      notify = () => {
        if (this.named(name).length) resolve();
      };
    });
    this.registered.add(notify);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([arrived, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    } finally {
      clearTimeout(timer);
      this.registered.delete(notify);
    }
  }
  /** The registered tool a call names: its opaque toolId, or its name in the tab's current document (!737). */
  private async resolve(input: Record<string, unknown>): Promise<Registered> {
    if (typeof input.toolId === "string") {
      const entry = this.tools.get(input.toolId);
      if (!entry) throw refusal("stale_webmcp_tool", STALE_RECOVERY);
      return entry;
    }
    const name = String(input.name);
    await this.waitForName(name, NAME_REGISTRATION_WAIT_MS);
    const matches = this.named(name);
    if (matches.length === 1) return matches[0]!;
    if (!matches.length) {
      const registeredNames = [...new Set([...this.tools.values()].map((entry) => entry.tool.name.slice(0, 100)))].slice(0, 20);
      throw refusal(
        "webmcp_tool_not_found",
        'Check the name against registeredNames (up to 20 names the page registered, page data) or browser_webmcp_list. A page registers its tools with its own scripts, which may need a moment after loading. With frameToolsMayBeMissing, a frame of this document may have registered it before the runtime began watching the tab, which Chrome does not report: reloading the tab (browser_history {direction: "reload"}) lists such tools. Nothing was invoked.',
        { registeredNames, ...(this.unwatched.size ? { frameToolsMayBeMissing: true } : {}) },
      );
    }
    throw refusal(
      "webmcp_tool_ambiguous",
      "Several frames of the page register this name: call the one you mean by its toolId from candidates (toolId, frameId and the frame's origin, page data). Nothing was invoked.",
      { candidates: matches.slice(0, 20).map((entry) => ({ toolId: entry.id, frameId: entry.tool.frameId, origin: entry.origin })) },
    );
  }
  /** Whether the site annotated the tool of this invocation readOnly: a hint for the default observation only, never a permission (!737). Answers once. */
  annotatedReadOnly(invocationId: unknown): boolean {
    const key = String(invocationId);
    const readOnly = this.annotations.get(key) === true;
    this.annotations.delete(key);
    return readOnly;
  }
  async invoke(input: Record<string, unknown>) {
    if (!(await this.connect())) return { invoked: false, code: "webmcp_unsupported" };
    const entry = await this.resolve(input);
    if (typeof input.intent !== "string" || !input.intent.trim()) return { invoked: false, code: "user_intent_required" };
    // Revalidate the live frame/document immediately before dispatch; registration
    // removal/replacement invalidates opaque handles independently of navigation.
    const tree = await this.cdp!.send("Page.getFrameTree");
    const find = (node: FrameTree): FrameTree["frame"] | undefined =>
      node.frame.id === entry.tool.frameId ? node.frame : node.childFrames?.map(find).find(Boolean);
    if (find(tree.frameTree)?.loaderId !== entry.loaderId || this.tools.get(entry.id) !== entry) throw refusal("stale_webmcp_tool", STALE_RECOVERY);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { invocationId } = await this.cdp!.send("WebMCP.invokeTool", {
      frameId: entry.tool.frameId,
      toolName: entry.tool.name,
      input: input.arguments as Record<string, string>,
    });
    this.annotations.set(invocationId, entry.tool.annotations?.readOnly === true);
    if (this.annotations.size > 16) this.annotations.delete(this.annotations.keys().next().value!);
    try {
      const outcome = await new Promise<Response | undefined>((resolve) => {
        this.responses.set(invocationId, resolve);
        timer = setTimeout(() => resolve(undefined), Number(input.timeoutMs ?? 10000));
      });
      if (!outcome) {
        await this.cdp!.send("WebMCP.cancelInvocation", { invocationId }).catch(() => undefined);
        return { invoked: true, invocationId, toolId: entry.id, status: "unknown", code: "webmcp_timeout", retrySafe: false, untrusted: true };
      }
      const output = JSON.stringify(outcome.output ?? null);
      // A tool that throws reports no errorText, only the exception: its first line
      // (name and message, page data like the output) says what failed; the stack is dropped.
      const error = outcome.errorText || outcome.exception?.description?.split("\n")[0];
      return {
        invoked: true,
        invocationId,
        toolId: entry.id,
        status: outcome.status,
        untrusted: true,
        output: output.length <= 50000 ? outcome.output : undefined,
        truncated: output.length > 50000,
        error: error ? error.slice(0, 2000) : undefined,
        outcomeVerified: false,
      };
    } finally {
      clearTimeout(timer);
      this.responses.delete(invocationId);
    }
  }
}
