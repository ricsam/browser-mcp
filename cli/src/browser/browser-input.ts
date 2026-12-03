import type { BrowserAction } from "./browser-runtime";
import { validateDocumentURL } from '../../../shared/document-url';
import { REF_FORMAT_PROBLEM, REF_PATTERN } from "../../../shared/browser-refs";
import { screenshotInputProblem } from '../../../shared/screenshot-input';
import { parseUploadTarget } from "./upload-input";
import { parseActionTarget, parseSnapshotInput } from "./snapshot-input";
import { parseNavigationExpectation, parseWaitInput } from "./browser-wait-input";
import { observedActions, validateControlInput } from "./browser-control-input";

type InputFields = { required: readonly string[]; optional: readonly string[] };

const browserInputFields = {
  list_tabs: { required: [], optional: [] },
  list_downloads: { required: [], optional: [] },
  get_download: { required: ["downloadId"], optional: ["offset", "maxBytes"] },
  open_tab: { required: [], optional: ["url", "disposition", "retention"] },
  close_tab: { required: ["tabId"], optional: [] },
  navigate: { required: ["tabId", "url"], optional: [] },
  set_viewport: { required: ["tabId"], optional: ["width", "height", "reset"] },
  read_page: { required: ["tabId"], optional: ["depth", "maxChars", "scope", "query", "frames", "offset", "limit", "snapshotId", "interactive", "filter", "boxes"] },
  screenshot: { required: ["tabId"], optional: ["fullPage", "crop", "ref", "selector", "deliver"] },
  move_mouse: { required: ["tabId", "x", "y"], optional: [] },
  mouse_click: { required: ["tabId"], optional: ["ref", "target", "x", "y", "button", "clickCount", "expectNavigation"] },
  scroll: { required: ["tabId"], optional: ["ref", "target", "direction", "amount", "x", "y"] },
  wait_for: {
    required: ["tabId"],
    optional: ["text", "textGone", "exact", "target", "scope", "frames", "match", "url", "loadState", "networkQuietMs", "ignoreUrls", "time", "state", "timeoutMs"],
  },
  form_input: { required: ["tabId"], optional: ["ref", "target", "value", "values", "checked"] },
  keyboard: { required: ["tabId", "keys"], optional: ["modifiers", "expectNavigation"] },
  keyboard_type: { required: ["tabId", "text"], optional: ["mode", "delayMs"] },
  run_js: { required: ["tabId", "code", "intent", "reason"], optional: [] },
  upload_files: { required: ["tabId", "files"], optional: ["ref", "selector", "chooserId"] },
  upload_begin: { required: ["tabId", "uploadId", "files"], optional: ["ref", "selector", "chooserId"] },
  upload_chunk: { required: ["tabId", "uploadId", "index", "offset", "base64"], optional: [] },
  upload_attach: { required: ["tabId", "uploadId", "hashes"], optional: [] },
  upload_abort: { required: ["tabId", "uploadId"], optional: [] },
  capabilities: { required: ["tabId"], optional: [] },
  batch: { required: ["tabId", "steps"], optional: ["budgetMs"] },
  inspect: { required: ["tabId"], optional: ["ref", "selector", "maxChars"] },
  hover: { required: ["tabId"], optional: ["ref", "target", "modifiers"] },
  drag: { required: ["tabId"], optional: ["sourceRef", "targetRef", "from", "to", "steps", "modifiers"] },
  select_text: { required: ["tabId"], optional: ["ref", "target", "start", "end", "text", "occurrence"] },
  edit_text: { required: ["tabId", "mode", "text"], optional: ["ref", "target"] },
  events: { required: ["tabId"], optional: ["kind", "after", "limit", "timeoutMs"] },
  handle_dialog: { required: ["tabId", "dialogId", "decision"], optional: ["promptText", "vaultId", "names", "expectedOrigin"] },
  diagnostics: { required: ["tabId"], optional: ["kind", "after", "limit", "level", "since", "failedOnly"] },
  history: { required: ["tabId", "direction"], optional: [] },
  present: { required: ["tabId", "mode"], optional: [] },
  tab_lifecycle: { required: ["tabId", "mode"], optional: ["preserveViewport"] },
  clipboard: { required: ["tabId", "mode", "scope", "intent"], optional: ["text"] },
  cancel_transfer: { required: ["tabId", "eventId"], optional: [] },
  export_page: { required: ["tabId", "format"], optional: ["assetIds"] },
  webmcp_list: { required: ["tabId"], optional: [] },
  webmcp_call: { required: ["tabId", "arguments", "intent"], optional: ["toolId", "name", "timeoutMs"] },
  port_forward: { required: ["workerPort"], optional: ["browserPort"] },
  list_port_forwards: { required: [], optional: [] },
  stop_port_forward: { required: ["forwardId"], optional: [] },
} satisfies Record<BrowserAction | "upload_files" | "port_forward" | "list_port_forwards" | "stop_port_forward", InputFields>;

export type BrowserInputAction = keyof typeof browserInputFields;

export const MAX_VIEWPORT_DIMENSION = 4_096;
export type BrowserViewport = { width: number; height: number };

// Call after normalizeBrowserInput so nullable optional model arguments are omitted.
export function parseViewportInput(input: Readonly<Record<string, unknown>>): BrowserViewport | null {
  if (input.reset !== undefined && typeof input.reset !== "boolean") throw new Error("set_viewport reset must be a boolean.");
  if (input.reset === true) {
    if (input.width !== undefined || input.height !== undefined)
      throw new Error("set_viewport accepts width/height or reset: true, not both.");
    return null;
  }
  const { width, height } = input;
  for (const [name, value] of Object.entries({ width, height })) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_VIEWPORT_DIMENSION) {
      throw new Error(
        `set_viewport requires ${name} to be an integer from 1 to ${MAX_VIEWPORT_DIMENSION} CSS pixels, or reset: true without dimensions.`,
      );
    }
  }
  return { width: width as number, height: height as number };
}

// Strict model tool schemas represent omitted optional fields as null. Normalize
// these before defaults, mutually exclusive alternatives, or Number() coercions.
// Required and unknown fields are never silently discarded.
export function normalizeBrowserInput(action: BrowserInputAction, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const fields: InputFields = browserInputFields[action];
  for (const key of fields.required) {
    if (input[key] === null || input[key] === undefined) throw new Error(`${action} requires ${key}.`);
  }
  const normalized = { ...input };
  for (const key of [...fields.optional, "screenshotId", "screenshot", ...(observedActions.has(action) ? ["observe", "expect"] : [])]) {
    if (normalized[key] === null) delete normalized[key];
  }
  return normalized;
}

/** Only checks arguments whose validity is independent of browser state. Run
 * before durable dispatch: a model may correct these errors without an effect
 * having been admitted. Click/navigation failures after dispatch stay unknown. */
export function preflightBrowserInput(action: BrowserInputAction, raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const input = normalizeBrowserInput(action, raw);
  // webmcp_call's default observation depends on the tool's annotations, so BrowserRuntime.execute
  // decides it (!737). expect still implies one, as it did when every call had a default observation.
  if (action === "webmcp_call" && input.expect !== undefined && input.observe === undefined) input.observe = { mode: "summary" };
  if (input.screenshot !== undefined || input.screenshotId !== undefined) {
    if (!["mouse_click", "move_mouse", "scroll", "drag"].includes(action) || input.ref !== undefined || input.sourceRef !== undefined || (input.x === undefined && input.from === undefined)) throw new Error("Screenshot coordinates require an explicit point or drag endpoints");
  }
  if (action === "screenshot") {
    const problem = screenshotInputProblem(input);
    if (problem) throw new Error(problem);
  }
  if (action === "screenshot" && input.crop !== undefined) {
    const crop = input.crop as Record<string, number>;
    if (!crop || !["x", "y", "width", "height"].every(key => Number.isInteger(crop[key]) && crop[key]! >= (key === "x" || key === "y" ? 0 : 1)) || input.fullPage === true) throw new Error("crop requires nonnegative x/y and positive width/height in viewport CSS pixels; omit fullPage");
  }
  validateControlInput(action, input);
  if (input.expect !== undefined) {
    if (!observedActions.has(action) || !input.observe) throw new Error("expect requires observe on a supported action.");
    parseWaitInput(input.expect as Record<string, unknown>);
  }
  if (action === "batch")
    for (const step of input.steps as { action: BrowserInputAction; input: Record<string, unknown> }[])
      if ((step.action as string) === "sleep") {
        if (!Number.isInteger(step.input.ms) || (step.input.ms as number) < 1 || (step.input.ms as number) > 5000 || Object.keys(step.input).some(key => key !== "ms"))
          throw new Error("A sleep step takes only ms, an integer from 1 to 5000.");
      } else preflightBrowserInput(step.action, { ...step.input, tabId: input.tabId });
  const ref = () => {
    if (typeof input.ref !== "string" || !REF_PATTERN.test(input.ref)) throw new Error(REF_FORMAT_PROBLEM);
  };
  const coordinates = (message: string) => {
    if (!Number.isFinite(Number(input.x)) || !Number.isFinite(Number(input.y))) throw new Error(message);
  };
  if (action === "port_forward") {
    for (const name of ["workerPort", "browserPort"])
      if (
        (name === "workerPort" || input[name] !== undefined) &&
        (!Number.isInteger(input[name]) || Number(input[name]) < 1 || Number(input[name]) > 65535)
      )
        throw new Error(`${name} must be an integer from 1 to 65535.`);
    if (Object.keys(input).some((name) => !["workerPort", "browserPort"].includes(name)))
      throw new Error("port_forward accepts only workerPort and browserPort.");
  }
  if (
    action === "stop_port_forward" &&
    (typeof input.forwardId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(input.forwardId))
  )
    throw new Error("stop_port_forward requires a valid forwardId.");
  if ((action === 'open_tab' || action === 'navigate') && input.url !== undefined) validateDocumentURL(input.url);
  if (action === "set_viewport") parseViewportInput(input);
  if (action === "read_page") parseSnapshotInput(input);
  if (action === "wait_for") parseWaitInput(input);
  if (action === "mouse_click" || action === "keyboard") parseNavigationExpectation(input.expectNavigation);
  if (action === "move_mouse") coordinates("move_mouse requires numeric x and y coordinates.");
  if (action === "mouse_click") {
    if (input.ref !== undefined && input.target !== undefined) throw new Error("mouse_click accepts one of ref, target or x/y.");
    if (input.ref !== undefined || input.target !== undefined) {
      if (input.x !== undefined || input.y !== undefined) throw new Error("mouse_click accepts one of ref, target or x/y.");
      if (input.ref !== undefined) ref();
      else parseActionTarget(input.target);
    } else if (input.x !== undefined || input.y !== undefined) coordinates("mouse_click by coordinates requires numeric x and y.");
  }
  if (action === "scroll") {
    if (input.ref !== undefined || input.target !== undefined) {
      if (input.ref !== undefined && input.target !== undefined) throw new Error("scroll accepts ref or target, not both.");
      if (["direction", "amount", "x", "y"].some((key) => input[key] !== undefined))
        throw new Error("scroll accepts ref or target, or wheel/pointer parameters, not both.");
      if (input.ref !== undefined) ref();
      else parseActionTarget(input.target);
    } else {
      if (!["up", "down", "left", "right"].includes(String(input.direction)))
        throw new Error('scroll requires ref or target, or direction "up", "down", "left", or "right".');
      if (input.x !== undefined || input.y !== undefined) coordinates("scroll requires numeric x and y when provided.");
    }
  }
  if (action === "upload_files" || action === "upload_begin") parseUploadTarget(input);
  if (action === "form_input") {
    const provided = ["value", "values", "checked"].filter((key) => input[key] !== undefined);
    if (provided.length !== 1) throw new Error("form_input requires exactly one of value, values, or checked.");
    if (provided[0] === "values" && (!Array.isArray(input.values) || input.values.some((value) => typeof value !== "string")))
      throw new Error("form_input values must be an array of strings.");
  }
  return input;
}
