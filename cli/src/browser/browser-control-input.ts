import { REF_PATTERN } from "../../../shared/browser-refs";
import { httpAuthInputProblem } from "../../../shared/http-auth";
import { parseActionTarget } from "./snapshot-input";

export const BROWSER_CONTROLS_CAPABILITY = "browser-controls.v2";
export const hasBrowserControls = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_CONTROLS_CAPABILITY);

// Shared by the server preflight and the local executor. No browser/Node imports.
export const observedActions = new Set([
  "navigate",
  "history",
  "mouse_click",
  "hover",
  "drag",
  "scroll",
  "form_input",
  "keyboard",
  "keyboard_type",
  "edit_text",
  "select_text",
  "handle_dialog",
  "webmcp_call",
]);
export const batchActions = new Set([
  "read_page",
  "inspect",
  "wait_for",
  "mouse_click",
  "hover",
  "scroll",
  "form_input",
  "keyboard",
  "keyboard_type",
  "select_text",
  "edit_text",
  "sleep",
]);
export const BROWSER_RECOVERY =
  "Input dispatch is not task completion. Inspect expanded/focused state, wait for the expected condition, then use a scoped or full snapshot and a screenshot before another click. Depth/clipping can omit portals. Never repeat an uncertain mutation without checking its outcome. Use trusted input for controlled/custom editors; JavaScript mutation is an explicit escape hatch.";

export function parseObservation(value: unknown): { mode: "summary" | "full"; maxChars: number } | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("observe must be false or {mode, maxChars}.");
  const v = value as Record<string, unknown>,
    mode = v.mode ?? "summary",
    maxChars = v.maxChars ?? 6000;
  if (!["summary", "full"].includes(String(mode)) || !Number.isInteger(maxChars) || Number(maxChars) < 1000 || Number(maxChars) > 30000)
    throw new Error("observe requires mode summary/full and maxChars from 1000 to 30000.");
  return { mode: mode as "summary" | "full", maxChars: Number(maxChars) };
}

export function validateControlInput(action: string, input: Record<string, unknown>): void {
  const integer = (name: string, min: number, max: number) => {
    if (input[name] !== undefined && (!Number.isInteger(input[name]) || Number(input[name]) < min || Number(input[name]) > max))
      throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  };
  const string = (name: string, max = 2000) => {
    if (typeof input[name] !== "string" || !String(input[name]).trim().length || String(input[name]).length > max)
      throw new Error(`Invalid ${name}.`);
  };
  const choice = (name: string, choices: string[]) => {
    if (!choices.includes(String(input[name]))) throw new Error(`${name} must be ${choices.join("/")}.`);
  };
  const ref = (name = "ref") => {
    string(name);
    if (!REF_PATTERN.test(String(input[name]))) throw new Error(`Invalid ${name}; read the page for a current ref.`);
  };
  if (observedActions.has(action)) parseObservation(input.observe);
  if (action === "open_tab" && input.retention !== undefined) choice("retention", ["temporary", "retained"]);
  if (action === "hover" || action === "select_text" || action === "edit_text" || action === "form_input") {
    if ((input.ref === undefined) === (input.target === undefined)) throw new Error(`${action} requires exactly one of ref or target.`);
    if (input.ref !== undefined) ref();
    else parseActionTarget(input.target);
  }
  if (action === "inspect") {
    if ((input.ref === undefined) === (input.selector === undefined)) throw new Error("inspect requires exactly one ref or selector.");
    if (input.ref !== undefined) ref();
    else string("selector");
    integer("maxChars", 100, 10000);
  }
  if (action === "drag") {
    if (input.sourceRef !== undefined || input.targetRef !== undefined) {
      ref("sourceRef");
      ref("targetRef");
      if (input.from !== undefined || input.to !== undefined) throw new Error("drag takes refs or coordinates, not both.");
    } else
      for (const key of ["from", "to"]) {
        const p = input[key] as Record<string, unknown> | undefined;
        if (!p || typeof p.x !== "number" || typeof p.y !== "number" || !Number.isFinite(p.x) || !Number.isFinite(p.y))
          throw new Error("drag requires finite from/to x/y coordinates.");
      }
    integer("steps", 2, 100);
  }
  if (
    input.modifiers !== undefined &&
    (!Array.isArray(input.modifiers) ||
      input.modifiers.some((m) => !["Alt", "Control", "ControlOrMeta", "Meta", "Shift"].includes(String(m))))
  )
    throw new Error("Invalid keyboard modifiers.");
  if (action === "select_text") {
    if (input.text !== undefined) {
      string("text", 10000);
      if (input.start !== undefined || input.end !== undefined) throw new Error("Select text or offsets, not both.");
    } else {
      if (input.start === undefined) throw new Error("select_text requires text or start (UTF-16 offset).");
      integer("start", 0, 1000000);
      integer("end", 0, 1000000);
    }
    integer("occurrence", 1, 10000);
  }
  if (action === "edit_text") {
    choice("mode", ["replace", "type", "paste"]);
    if (typeof input.text !== "string" || input.text.length > (input.mode === "type" ? 500 : 100000))
      throw new Error("Invalid or oversized text.");
  }
  if (action === "history") choice("direction", ["back", "forward", "reload"]);
  if (action === "present") choice("mode", ["focus", "show", "hide"]);
  if (action === "tab_lifecycle") choice("mode", ["retain", "temporary", "handoff", "cleanup"]);
  if (action === "handle_dialog") {
    string("dialogId", 100);
    choice("decision", ["accept", "dismiss"]);
    if (input.promptText !== undefined && (typeof input.promptText !== "string" || input.promptText.length > 10000))
      throw new Error("Invalid promptText.");
    // An HTTP sign-in with names of local vault values, never the values (!799).
    const problem = httpAuthInputProblem(input);
    if (problem) throw new Error(problem);
  }
  if (action === "events" || action === "diagnostics") {
    integer("timeoutMs", 500, 25000);
    integer("after", 0, Number.MAX_SAFE_INTEGER);
    integer("limit", 1, 200);
    if (input.kind !== undefined)
      choice(
        "kind",
        action === "diagnostics" ? ["console", "page_error", "request"] : ["dialog", "chooser", "download", "navigation", "action"],
      );
    if (input.since !== undefined && (typeof input.since !== "string" || !Number.isFinite(Date.parse(input.since))))
      throw new Error("since must be a valid ISO timestamp.");
  }
  if (action === "cancel_transfer") {
    string("eventId", 100);
  }
  if (action === "clipboard") {
    choice("mode", ["read", "write"]);
    choice("scope", ["system"]);
    string("intent");
    if (input.mode === "write" && (typeof input.text !== "string" || input.text.length > 100000))
      throw new Error("Clipboard text is limited to 100000 characters.");
  }
  if (action === "export_page") {
    choice("format", ["text", "html", "pdf", "assets"]);
    if (
      input.assetIds !== undefined &&
      (input.format !== "assets" ||
        !Array.isArray(input.assetIds) ||
        input.assetIds.length < 1 ||
        input.assetIds.length > 20 ||
        input.assetIds.some((id) => typeof id !== "string" || id.length > 100))
    )
      throw new Error("assetIds requires assets format and 1–20 observed ids.");
  }
  if (action === "webmcp_call") {
    if ((input.toolId === undefined) === (input.name === undefined)) throw new Error("webmcp_call requires exactly one of name or toolId.");
    if (input.toolId !== undefined) string("toolId", 100);
    else string("name", 256);
    string("intent");
    if (
      !input.arguments ||
      typeof input.arguments !== "object" ||
      Array.isArray(input.arguments) ||
      JSON.stringify(input.arguments).length > 50000
    )
      throw new Error("WebMCP arguments must be an object of at most 50000 characters.");
    integer("timeoutMs", 500, 25000);
  }
  if (action === "run_js") {
    choice("intent", ["read", "mutate"]);
    string("reason");
  }
  if (action === "batch") {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 8)
      throw new Error("batch requires 1–8 deterministic steps in one tab.");
    integer("budgetMs", 500, 30000);
    for (const step of input.steps as any[]) {
      if (
        !step ||
        !batchActions.has(step.action) ||
        !step.input ||
        typeof step.input !== "object" ||
        Array.isArray(step.input) ||
        "tabId" in step.input
      )
        throw new Error("Invalid batch step. Nested batches, tab switches, scripts and transfers are not supported.");
    }
  }
}
