/**
 * Observation freshness metadata (Threadline !554). Lets an agent tell an image or
 * read taken before an action's effect arrived ("not changed yet") from one that
 * reflects a settled page. Network and action state are runtime-local and never
 * require another renderer round trip; document state is sampled with the
 * observation when that is free.
 */
export type NetworkState = { navigationPending: boolean; pendingRequests: number; networkIdleMs: number | null };
export type RecordedAction = { operation: string; endedAt: number };
export type DocumentState = { readyState?: unknown; visibilityState?: unknown };
/** An open passkey prompt (see passkey-guard.ts); its dialogId is the browser_events dialog id. */
export type PasskeyPromptState = { dialogId: string; request: "get" | "create"; openedAt: string };
export type PageState = {
  capturedAt: string;
  readyState?: string;
  visibilityState?: string;
  navigationPending: boolean;
  pendingRequests: number;
  networkIdleMs: number | null;
  lastAction: { operation: string; endedAt: string; msBeforeCapture: number } | null;
  /** Chrome shows a passkey prompt for the tab: input is ignored until it is completed or cancelled. */
  passkeyPrompt?: PasskeyPromptState;
};

const READY_STATES = new Set(["loading", "interactive", "complete"]);
const VISIBILITY_STATES = new Set(["visible", "hidden", "prerender"]);

/** Page-reported values are untrusted: only the standard enumerations are passed on. */
export function pageState(
  capturedAt: number,
  network: NetworkState,
  lastAction?: RecordedAction,
  document?: DocumentState,
  passkeyPrompt?: PasskeyPromptState | null,
): PageState {
  return {
    capturedAt: new Date(capturedAt).toISOString(),
    ...(typeof document?.readyState === "string" && READY_STATES.has(document.readyState) ? { readyState: document.readyState } : {}),
    ...(typeof document?.visibilityState === "string" && VISIBILITY_STATES.has(document.visibilityState)
      ? { visibilityState: document.visibilityState }
      : {}),
    ...network,
    lastAction: lastAction
      ? { operation: lastAction.operation, endedAt: new Date(lastAction.endedAt).toISOString(), msBeforeCapture: Math.max(0, capturedAt - lastAction.endedAt) }
      : null,
    ...(passkeyPrompt ? { passkeyPrompt: { dialogId: passkeyPrompt.dialogId, request: passkeyPrompt.request, openedAt: passkeyPrompt.openedAt } } : {}),
  };
}

/**
 * Operations that can change page state. Observations are never recorded as the last action.
 * upload_files is the data plugin's attachment, which records itself through RuntimeAccess.noteAction (!586).
 */
export const PAGE_EFFECT_OPERATIONS = new Set([
  "open_tab", "navigate", "history", "set_viewport", "present",
  "mouse_click", "move_mouse", "hover", "drag", "scroll", "form_input", "keyboard", "keyboard_type", "select_text", "edit_text",
  "run_js", "upload_attach", "upload_files", "handle_dialog", "webmcp_call",
]);
