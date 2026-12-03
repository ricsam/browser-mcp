/**
 * MCP App (SEP-1865) for `ui://browser-mcp/live-view`, rendered by hosts for
 * the `browser_watch` tool result. Built as one self-contained HTML document
 * (dist/web/mcp-app/live-view.html); the only network access is the relay
 * WebSocket declared in the resource's `_meta.ui.csp.connectDomains`.
 *
 * 1. `browser_watch` result → `structuredContent: { browserId, tabId?, watchUrl? }`.
 * 2. For every (re)connection the app calls the app-only tool
 *    `browser_watch_ticket` through the host (`tools/call`) and gets
 *    `structuredContent: { ticket, relayUrl, expiresAt }`. Tickets are never
 *    reused, stored, or shown to the model; a transcript reload renders a new
 *    app instance, which requests a fresh ticket.
 * 3. The ticket is sent in the relay WebSocket's first message, never in a URL.
 */
import "./zod-jitless";
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiDisplayMode,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { iconButton, type IconName } from "./icons";
import { LiveViewer } from "./viewer";
import { checkGrant, type TicketGrant } from "./wire";
import "./viewer.css";
import "./mcp-app.css";

export const WATCH_TICKET_TOOL = "browser_watch_ticket";
const MODES: McpUiDisplayMode[] = ["inline", "fullscreen", "pip"];
/** How to switch to each mode: hosts often render the app small inline first, so full screen is one click away. */
const MODE_BUTTON: Record<McpUiDisplayMode, { label: string; title: string; icon: IconName }> = {
  inline: { label: "Exit full screen", title: "Show the live view in the conversation again", icon: "exitFullscreen" },
  fullscreen: { label: "Full screen", title: "Show the live view as large as possible", icon: "fullscreen" },
  pip: { label: "Pop out", title: "Keep the live view in a small floating window", icon: "popOut" },
};
/** Inline, without a size from the host: the picture follows the width, up to this height (px). */
const INLINE_STAGE_MAX = 560;
/** The toolbar, a notice and padding around the picture, subtracted from a host's maximum height (px). */
const CHROME_ALLOWANCE = 96;

type Target = { browserId: string; tabId?: string; watchUrl?: string };

const root = document.getElementById("app")!;
const app = new App(
  { name: "browser-mcp-live-view", version: "1.1.0" },
  { availableDisplayModes: MODES },
);
let viewer: LiveViewer | undefined;
let target: Target | undefined;
let inputTabId: string | undefined;
let fontsApplied = false;

const modeButtons = new Map<McpUiDisplayMode, HTMLButtonElement>();
for (const mode of MODES) {
  const { label, title, icon } = MODE_BUTTON[mode];
  const button = iconButton(`lv-mode lv-mode-${mode}`, icon, label, title);
  button.dataset.mode = mode;
  button.hidden = true;
  button.addEventListener("click", () => {
    void app
      .requestDisplayMode({ mode })
      .then((result) => applyMode(result.mode))
      .catch(() => {});
  });
  modeButtons.set(mode, button);
}
const dashboardLink = iconButton("lv-dashboard", "external", "Open in dashboard", "Open this live view in the Browser MCP dashboard (sign-in required)");
dashboardLink.hidden = true;
dashboardLink.addEventListener("click", () => {
  if (target?.watchUrl) void app.openLink({ url: target.watchUrl }).catch(() => {});
});

function applyMode(mode: McpUiDisplayMode | undefined) {
  const current = mode ?? "inline";
  document.documentElement.dataset.displayMode = current;
  const available = app.getHostContext()?.availableDisplayModes ?? [];
  // Offer only modes both sides support, and never the current one; full screen returns inline, not to a pop-out.
  for (const [candidate, button] of modeButtons)
    button.hidden = candidate === current || !available.includes(candidate) || (candidate === "pip" && current === "fullscreen");
  applySize();
}

/**
 * Size the picture to what the host gives the app. A fixed height (or full screen, or a
 * pop-out) is filled; otherwise the picture follows the width, capped by the host's maximum
 * height or INLINE_STAGE_MAX. Never by viewport units inline: the host sizes the frame to
 * this document, so they would shrink it step by step.
 */
function applySize() {
  const html = document.documentElement;
  const mode = html.dataset.displayMode ?? "inline";
  const dimensions = app.getHostContext()?.containerDimensions as { height?: number; maxHeight?: number } | undefined;
  const fixed = typeof dimensions?.height === "number" && dimensions.height > 0;
  if (mode !== "inline" || fixed) html.dataset.fill = "true";
  else delete html.dataset.fill;
  const maxHeight = typeof dimensions?.maxHeight === "number" && dimensions.maxHeight > 0 ? dimensions.maxHeight : Infinity;
  html.style.setProperty("--mcp-stage-max", `${Math.round(Math.max(160, Math.min(INLINE_STAGE_MAX, maxHeight - CHROME_ALLOWANCE)))}px`);
}

function applyContext(context: McpUiHostContext | undefined) {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts && !fontsApplied) {
    fontsApplied = true;
    applyHostFonts(context.styles.css.fonts);
  }
  applyMode(context.displayMode);
}

function safeWatchUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.protocol === "https:" || (url.protocol === "http:" && local) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function notice(text: string) {
  viewer?.destroy();
  viewer = undefined;
  const box = document.createElement("div");
  box.className = "mcp-placeholder";
  box.setAttribute("role", "status");
  box.textContent = text;
  root.replaceChildren(box);
}

async function getTicket(): Promise<TicketGrant> {
  const current = target;
  if (!current) throw new Error("No browser to watch.");
  const result = await app.callServerTool({
    name: WATCH_TICKET_TOOL,
    arguments: current.tabId ? { tabId: current.tabId } : {},
  });
  if (result.isError) {
    const text = result.content?.find((item) => item.type === "text");
    throw new Error(text && "text" in text ? String(text.text).slice(0, 300) : "Could not get a view ticket.");
  }
  return checkGrant(result.structuredContent);
}

function mount(next: Target) {
  if (viewer && target && target.browserId === next.browserId && target.tabId === next.tabId) return;
  target = next;
  viewer?.destroy();
  root.replaceChildren();
  dashboardLink.hidden = !next.watchUrl || !app.getHostCapabilities()?.openLinks;
  viewer = new LiveViewer(root, {
    getTicket,
    actions: [...modeButtons.values(), dashboardLink],
    // The host shows the app inside a conversation: keep it to the picture and its controls
    // (the relay note stays on the dashboard page and in the docs).
    footnote: false,
  });
  applyMode(app.getHostContext()?.displayMode);
  viewer.start();
}

app.ontoolinput = (params) => {
  const tabId = params.arguments?.tabId;
  if (typeof tabId === "string" && tabId.length <= 200) inputTabId = tabId;
};
app.ontoolresult = (result) => {
  const content = result.structuredContent as Record<string, unknown> | undefined;
  if (result.isError || !content || typeof content.browserId !== "string") {
    const text = result.content?.find((item) => item.type === "text");
    notice(text && "text" in text ? String(text.text).slice(0, 500) : "Live view is not available for this result.");
    return;
  }
  mount({
    browserId: content.browserId,
    tabId: typeof content.tabId === "string" ? content.tabId : inputTabId,
    watchUrl: safeWatchUrl(content.watchUrl),
  });
};
app.ontoolcancelled = () => notice("The watch request was cancelled.");
app.onhostcontextchanged = () => applyContext(app.getHostContext());
app.onteardown = async () => {
  viewer?.destroy();
  viewer = undefined;
  return {};
};

void app
  .connect()
  .then(() => applyContext(app.getHostContext()))
  .catch(() => notice("This view needs an MCP Apps host. Use the watch link from the tool result instead."));
