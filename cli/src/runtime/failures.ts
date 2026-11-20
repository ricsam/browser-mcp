import { randomUUID } from 'node:crypto'

/** Only constant, non-page-derived fields cross the relay on failure, except explicit
 * untrusted `details` (e.g. a browser_run_js script's own bounded exception). A fault
 * after dispatch is an unknown outcome unless it is `definite` (it certainly did not happen). */
export class RuntimeFault extends Error {
  constructor(readonly code: string, readonly recovery: string, readonly beforeDispatch = false, readonly details?: Record<string, unknown>, readonly definite = false) { super(code) }
}
export type ScreenshotStage = 'screenshot_prepare' | 'screenshot_geometry' | 'screenshot_target' | 'screenshot_metrics' | 'screenshot_capture' | 'screenshot_encode' | 'screenshot_upload' | 'screenshot_reply'
export type FailureTiming = { elapsedMs: number; stageElapsedMs: number }
export const OBSERVATION_OPERATIONS = new Set(['list_tabs','list_downloads','read_page','screenshot','wait_for','capabilities','inspect','events','diagnostics','export_page','webmcp_list','runtime_health','performance_metrics'])
/**
 * Operations whose failures are reported like observations': definitely failed, safe to retry.
 * A browser_run_js script declared intent read counts as one (!738): the agent declares that it
 * changes nothing, and a read is safe to repeat.
 */
export const isObservation = (op: string, args?: Readonly<Record<string, unknown>>) => OBSERVATION_OPERATIONS.has(op) || (op === 'run_js' && args?.intent === 'read')
/** Takeover: refused before dispatch while the user controls the target tab in live view. */
export const USER_IN_CONTROL_MESSAGE = 'The user controls this tab in live view (takeover), so the agent cannot use it now. No action was dispatched.'
// A refusal after admission is this request's receipt, so a retry needs a fresh idempotency key.
export const USER_IN_CONTROL_RECOVERY = 'Wait for the user to give control back with browser_takeover_status {tabId, waitMs}, or ask for it with browser_takeover_reclaim and respect a declined request. Other tabs keep working. Once you have control, observe this tab again before acting; retry only with a fresh idempotency key.'
const messages: Record<string,string> = {
  user_in_control: USER_IN_CONTROL_MESSAGE,
  unsupported_target: 'Chrome does not expose the interface required by this operation on this target.',
  browser_operation_unsupported: 'Chrome reported that this operation or protocol method is not supported on this target.',
  tab_closed: 'The tab is closed or detached.',
  tab_crashed: 'The renderer of this tab, or of a cross-site frame in it, crashed. See recovery for what still works in the tab.',
  runtime_disconnected: 'The runtime or browser connection ended.',
  context_destroyed: 'The document execution context changed during the operation.',
  execution_timeout: 'The browser operation exceeded its internal wait budget.',
  screenshot_capture_timeout: 'Chrome did not finish screenshot preparation/rendering/image capture within 15 seconds.',
  screenshot_upload_timeout: 'The captured screenshot did not finish uploading within its remaining transfer budget.',
  screenshot_stale: 'The screenshot is stale: the tab navigated, scrolled, resized or ran another action since it was taken, or the screenshotId is not the latest screenshot of this tab. No action was dispatched.',
  screenshot_point_outside: 'The point is outside the screenshot image. No action was dispatched.',
  screenshot_target_outside_viewport: 'The screenshot point maps outside the current viewport. No action was dispatched.',
  screenshot_size_invalid: 'The screenshot size is invalid. No action was dispatched.',
  // Element screenshots and screenshot files (!735). The selector and sizes are only in result fields.
  screenshot_target_missing: 'The selector matches no element in the main frame. No screenshot was taken.',
  screenshot_target_ambiguous: 'The selector matches more than one element (result.matchCount); an element screenshot needs exactly one. No screenshot was taken.',
  screenshot_target_invalid: 'The selector is not valid. No screenshot was taken.',
  screenshot_target_not_visible: 'The element is not visible: it is not displayed, has no size, lies outside the page or is hidden. No screenshot was taken.',
  screenshot_target_unstable: 'The element did not hold still within 5 seconds: it kept moving or resizing. No screenshot was taken; the page may have scrolled toward it.',
  screenshot_image_too_large: 'The capture is too large to return as an image: result.size bytes, more than result.maxBytes (the 5 MiB image bound once base64-encoded). No image was delivered.',
  screenshot_file_too_large: 'The full-resolution file is too large: result.size bytes, more than result.maxBytes (the 20 MiB file bound). No file was delivered.',
  script_exception: 'The script threw an exception. Its name, bounded message, location and the tab URL are in result.scriptException (untrusted); the stack is suppressed.',
  transfer_failed: 'The file transfer failed or its completion could not be confirmed.',
  resource_unavailable: 'The requested resource is unavailable. No download link was created.',
  resource_not_found: 'No resource with this ID is visible to this session.',
  upload_not_ready: 'A staged upload is not ready to attach.',
  scope_rejected: 'Runtime scope or tab ownership was rejected.',
  runtime_operation_failed: 'The browser operation failed; page-derived details are suppressed.',
  browser_session_ended: 'This tab or name belongs to a browser session that was ended: its Chrome was closed and its profile, with its sign-ins and site data, deleted. No action was dispatched.',
  browser_session_not_found: 'This browser has no browser session with that name or ID. Nothing was changed.',
  browser_session_exists: 'This browser already has a browser session with that name. Nothing was changed.',
  browser_session_limit: 'This browser already holds the maximum number of browser sessions besides the default. Nothing was changed.',
  browser_session_default: 'The default session is the browser\'s own profile and cannot be ended. Nothing was changed.',
  browser_session_name_invalid: 'The browser session name is invalid. Nothing was changed.',
  browser_session_start_failed: 'The browser session\'s Chrome did not start, so no tab was opened.',
  browser_session_end_failed: 'The browser session was not ended: its Chrome did not stop, or its profile could not be removed. The browser session remains; ending it again is safe.',
  browser_sessions_unavailable: 'This runtime cannot run browser sessions right now. Nothing was changed.',
  // Pointer and form actions on a ref (browser-target.ts, !763). Page data (what covers an
  // element, a select's options) is only in result fields, never in these messages.
  ref_stale: 'The ref\'s element is no longer in the page: it was removed or re-rendered, or the page navigated, after the browser_read_page that printed it. No input was dispatched.',
  target_not_actionable: 'A pointer could not reach the ref\'s element where a person would: result.reason says why (covered, hidden, disabled, outside_viewport, no_pointer_input or unstable), and result.cover and result.layer name what covers it (untrusted page data).',
  not_a_form_field: 'The ref is not a form field whose value can be set: it takes typed text, as a code editor\'s input does, or no text at all (result.kind). Nothing was changed.',
  check_state_unchanged: 'A click where the checkbox or radio button\'s widget is drawn did not change its state.',
  // A click whose input the page had not finished handling within five seconds (!843): its effect is unknown.
  page_busy: 'The click\'s input reached the page, which had not finished handling it within five seconds: a script of the page was still running. Whether the click took effect is unknown.',
  // The tab loads another page (!845). Its URL is only in result.pendingNavigation, marked untrusted.
  navigation_loading: 'The tab is loading another page that has not arrived yet (result.pendingNavigation, untrusted). Until it does, Chrome answers no read of the page the tab still shows, nor actions on its elements. Nothing was dispatched.',
  option_not_found: 'No option of the select matches the request; result.options lists its first options (untrusted page data). Nothing was changed.',
  invalid_browser_input: 'The request does not fit this operation or its target element. Nothing was changed.',
  pointer_unknown: 'This tab has no known pointer position to click at. Nothing was clicked.',
  // Refusals before anything reached the page (!729): definite, so a corrected request is safe.
  queue_wait_expired: 'The request expired or was interrupted before browser dispatch. No action was dispatched.',
  stale_queued_target: 'The target document changed while the request waited. No action was dispatched.',
  screenshot_crop_outside_viewport: 'The crop does not fit inside the current viewport (result.viewport, CSS pixels). No screenshot was taken.',
  file_input_not_found: 'No element in this tab matches the file input ref or selector. Nothing was attached.',
  file_input_ambiguous: 'The file input selector matches several elements (result.matchCount). Nothing was attached.',
  not_a_file_input: 'The target is not a file input in the page that takes files: directory inputs, and inputs not in the page, are not supported. Nothing was attached.',
  file_input_single: 'This file input takes one file, and more were given. Nothing was attached.',
  file_chooser_expired: 'The file chooser is no longer open: it was used or cancelled, or its document changed. Nothing was attached.',
  frame_not_found: 'A frames selector does not match exactly one loaded iframe. Nothing was dispatched.',
  target_changed: 'The tab navigated, or its frame or this session\'s ownership of it changed, before anything was dispatched. Nothing was dispatched.',
  browser_session_stopped: 'The browser session\'s Chrome stopped (it was quit or crashed), so the runtime no longer follows its tabs.',
  // WebMCP tool resolution (browser-webmcp.ts, !737): refused before anything is invoked.
  stale_webmcp_tool: 'This toolId no longer names a tool of the tab\'s current document: the page navigated or replaced or removed the tool. Nothing was invoked.',
  webmcp_tool_not_found: 'No WebMCP tool with this name is registered in the tab\'s current document. Nothing was invoked.',
  webmcp_tool_ambiguous: 'Several frames of the tab\'s document register a WebMCP tool with this name; result.candidates lists their toolIds. Nothing was invoked.',
  // An action's target locator (!734). Candidates are page data, only in result fields.
  target_not_found: 'No visible element of the main document matched the target within five seconds, so nothing was dispatched. result.candidates lists similar visible elements with their refs, if any (untrusted page data).',
  target_ambiguous: 'The target matched more than one visible element, so nothing was dispatched. result.candidates lists them with their refs (untrusted page data).',
  target_invalid: 'The target cannot be resolved in this page: its selector does not parse, or it reaches into an iframe. Nothing was dispatched.',
  target_unresolved: 'The page did not answer while the target was being resolved, so nothing was dispatched.',
  // HTTP sign-ins (http-auth.ts, !799): refused before anything reached the site. The sign-in's
  // origin and realm (the server's own text) are only in result.httpAuth, marked untrusted.
  http_auth_credentials_required: 'This HTTP sign-in needs a username and password: accept it with vaultId, names and expectedOrigin, dismiss it, or let the user sign in in live view. Nothing was sent to the site.',
  http_auth_origin_mismatch: 'The HTTP sign-in is for another origin than expectedOrigin (result.httpAuth.origin, result.expectedOrigin). Nothing was sent to the site.',
  http_auth_frame_refused: 'An iframe of another origin than the page asks for these credentials (result.httpAuth.origin, result.pageOrigin): vault values answer only sign-ins of the page\'s own origin. Nothing was sent to the site.',
  http_auth_logging_enabled: 'The runtime runs with Playwright\'s protocol logging enabled (the DEBUG environment variable), which would print the password. Nothing was sent to the site.',
  http_auth_secret_unavailable: 'The vault values for this sign-in are not available to this session: the vaultId or a name is unknown, or the vault expired or ended with its source document. Nothing was sent to the site.',
  http_auth_closed: 'The HTTP sign-in closed while its vault values were read. Nothing was sent to the site.',
  http_auth_username_unsupported: 'The username contains a colon, which HTTP Basic authentication cannot send. Nothing was sent to the site.',
  http_auth_answer_pending: 'This HTTP sign-in is being answered already. Nothing more was sent to the site.',
  // browser_profile and browser_performance_metrics (cli/src/profiling). Recordings never change the page.
  recording_active: 'This tab is already recording (result.activeRecording), and a tab records one profile at a time. Nothing was started.',
  too_many_recordings: 'The browser already runs the most recordings it runs at once. Nothing was started.',
  trace_in_progress: 'Chrome records one trace at a time, and it is already tracing: another tab of this browser, or DevTools\' Performance panel. Nothing was started.',
  recording_not_found: 'This tab has no such recording of this agent session. Nothing was changed.',
  recording_owned_by_another_session: 'Another agent session started this recording; only it can stop it or read its result. Nothing was changed.',
  profile_start_failed: 'Chrome did not start recording, so no recording is running. The page was not changed.',
  profile_collection_failed: 'Chrome did not return what it recorded, so nothing was saved. The page was not changed.',
  trace_tab_unidentified: 'Chrome\'s trace did not identify this tab\'s renderer process, so it could not be limited to this tab and nothing was saved.',
  tab_handed_off: 'The tab was handed to the user while it was recording, so the recording stopped and nothing was saved.',
  session_ended: 'The agent session ended while recording, so nothing was saved.',
  file_quota_exceeded: 'The file does not fit in what this session or browser may keep on the browser host. Nothing was kept.',
  metrics_unavailable: 'Chrome did not report the tab\'s performance counters in time. Nothing was changed.',
}
/** The constant message the relay reports for a fault code. */
export const faultMessage = (code: string) => messages[code] ?? 'Runtime operation rejected.'
/** A browser_run_js script declared intent read failed (!738): constant text, page data stays in scriptException. */
export const READ_SCRIPT_RECOVERY = 'Review the submitted script and the exception details (untrusted page data). The script was declared intent read, so its failure is reported like an observation\'s: correct it and run it again. If it did change the page after all, observe the page before repeating it.'
/** A failure's class from the runtime's own error text, which is never returned or logged. */
function failureClass(text: string): string | undefined {
  // Playwright's calls in a page it saw crash (tab-crash.ts), and raw reads of a crashed renderer.
  return /Target crashed|Page crashed/i.test(text) ? 'tab_crashed' :
    /no longer open|Target page, context or browser has been closed|Target closed|Frame was detached/i.test(text) ? 'tab_closed' :
    /Runtime disconnected|Browser closed|browser has been closed|Connection closed/i.test(text) ? 'runtime_disconnected' :
    /Execution context was destroyed|destroying its JavaScript context|Cannot find context with specified id/i.test(text) ? 'context_destroyed' :
    /Timeout|timed out|time out/i.test(text) ? 'execution_timeout' :
    /Protocol error.*(?:not supported|not allowed|wasn't found|Method not found)|Printing is not available|not available in an isolated browser context/i.test(text) ? 'browser_operation_unsupported' :
    undefined
}
const NOT_DISPATCHED_RECOVERY: Record<string, string> = {
  tab_crashed: 'Nothing was dispatched: the tab had crashed. browser_list_tabs marks the tab crashed and says what still works in it; to continue, open the page in a new tab with browser_open_tab.',
  tab_closed: 'Nothing was dispatched: the tab had closed. Use browser_list_tabs to choose an open tab.',
  runtime_disconnected: 'Nothing was dispatched: the browser connection ended first. Reconnect the runtime and call browser_runtime_health before sending a fresh request.',
  context_destroyed: 'Nothing was dispatched: the document changed first (it navigated or reloaded). Observe the tab again before sending a fresh request.',
  execution_timeout: 'Nothing was dispatched: a read the operation needed first did not finish in time. Call browser_runtime_health and observe the tab again before sending a fresh request.',
  runtime_operation_failed: 'Nothing was dispatched. Observe the tab again and check the request, then send it again with a fresh idempotency key; call browser_runtime_health if the runtime may be unavailable.',
}
/**
 * A failure raised before the operation dispatched anything (!729): a definite
 * refusal, whatever threw it. Nothing reached the page, so the result is
 * retry-safe. A RuntimeFault keeps its code, recovery and details; any other
 * error gets the class of its own text, never a script's or a transfer's.
 */
export function notDispatchedFault(error: unknown): RuntimeFault {
  if (error instanceof RuntimeFault) return error.beforeDispatch ? error : new RuntimeFault(error.code, error.recovery, true, error.details, error.definite)
  const code = failureClass(error instanceof Error ? error.message : '') ?? 'runtime_operation_failed'
  return new RuntimeFault(code, NOT_DISPATCHED_RECOVERY[code] ?? NOT_DISPATCHED_RECOVERY.runtime_operation_failed!, true)
}
export const OPENED_TAB_RECOVERY = 'The tab was opened and is result.tab; only its first navigation failed, and whether it reached the site is unknown. Look at the tab (browser_screenshot, or its url and crashed in browser_list_tabs) before deciding: navigate it again with browser_navigate, or close it with browser_close_tab. Do not open another tab for the same address without checking.'
/**
 * browser_open_tab's first navigation failed after its tab was created (!793). The tab certainly
 * exists, so the failure carries it in details.tab: the server registers it as the opening session's,
 * with the retention it asked for. Whether the navigation reached the site is unknown, so the outcome
 * stays unknown. The failure keeps its class (a timeout, a crash, or another browser failure).
 */
export function openedTabFault(error: unknown, tab: Record<string, unknown>): RuntimeFault {
  const code = error instanceof RuntimeFault ? error.code : failureClass(error instanceof Error ? error.message : '') ?? 'runtime_operation_failed'
  return new RuntimeFault(code, OPENED_TAB_RECOVERY, false, { ...(error instanceof RuntimeFault ? error.details : {}), tab })
}
/**
 * `dispatched` false: the operation failed before its first dispatch (the relay tracks it), so nothing reached the page.
 * `observation`: the operation's failures are reported like an observation's (isObservation, !738).
 */
export function failureFor(error: unknown, op: string, operationId: string, stage: string, timing?: FailureTiming, dispatched = true, observation = OBSERVATION_OPERATIONS.has(op)) {
  if (!dispatched) error = notDispatchedFault(error)
  // Classify locally; NEVER return or log raw exceptions, arguments, URLs or stacks.
  const text = error instanceof Error ? error.message : ''
  let code = error instanceof RuntimeFault ? error.code : failureClass(text) ??
    (stage === 'transfer' ? 'transfer_failed' : op === 'run_js' ? 'script_exception' :
    /download|upload|transfer|resource|grant/i.test(op) ? 'transfer_failed' : 'runtime_operation_failed')
  if (op === 'screenshot' && code === 'execution_timeout') {
    if (stage === 'screenshot_capture') code = 'screenshot_capture_timeout'
    if (stage === 'screenshot_upload') code = 'screenshot_upload_timeout'
  }
  if (op === 'screenshot' && stage === 'screenshot_upload' && code === 'runtime_operation_failed') code = 'transfer_failed'
  const outcome = error instanceof RuntimeFault && error.beforeDispatch ? 'not_dispatched' : observation || (error instanceof RuntimeFault && error.definite) ? 'failed' : 'unknown'
  const recovery = error instanceof RuntimeFault ? error.recovery :
    code === 'tab_crashed' ? 'The tab crashed during this operation, which was not retried; an action may have taken effect before the crash. browser_list_tabs marks the tab crashed and says what still works in it. To continue, open the page in a new tab with browser_open_tab; do not repeat an action that may have caused the crash as it was.' :
    op === 'screenshot' ? 'Call browser_runtime_health. A settled screenshot failure can leave admission ready; health does not probe Chrome capture. The stage identifies geometry (including a bounded web-font wait), capture (Chrome render/encode work), encoding or upload, not a specific Chrome cause. No screenshot was delivered and no automatic retry occurred. Inspect the target before deciding on a fresh screenshot; never replay a prior mutation or recover without approval.' :
    code === 'runtime_disconnected' ? 'Reconnect the runtime, then call browser_runtime_health. Do not repeat an uncertain mutation.' :
    code === 'tab_closed' ? 'Use browser_list_tabs to select an existing tab. Do not replay the prior mutation.' :
    code === 'execution_timeout' ? 'Call browser_runtime_health to distinguish a settled wait from quarantined execution. A timeout does not cancel page effects.' :
    code === 'transfer_failed' ? 'Inspect browser_transfer_status and browser_list_downloads. Reissue a grant only for retained bytes; do not repeat a website action.' :
    code === 'browser_operation_unsupported' ? 'Use browser_capabilities for interface prerequisites. Other operations, including navigation away, may still work. For original document bytes use an available website/viewer download control, browser_list_downloads and browser_create_download. Do not replay an uncertain mutation.' :
    code === 'script_exception' ? (observation ? READ_SCRIPT_RECOVERY : 'Review the submitted script locally. Effects before the exception may have occurred; do not replay automatically.') :
    'Call browser_runtime_health, then browser_capabilities for a supported target. Do not repeat an uncertain mutation.'
  const diagnosticId = randomUUID()
  console.error(JSON.stringify({event:'runtime_failure',diagnosticId,operationId,operation:op,stage,code,outcome,...timing}))
  return {error:{code,message:messages[code] ?? 'Runtime operation rejected.'},outcome,result:{diagnosticId,operationId,category:code,stage,...timing,...(error instanceof RuntimeFault ? error.details : undefined),recovery,retrySafe:outcome !== 'unknown',executionState:outcome==='not_dispatched'?'not_started':'settled',cancellationConfirmed:false}}
}
