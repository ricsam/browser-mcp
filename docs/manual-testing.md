# Manual testing with a real agent

## Policy

**Product testing is manual only.** An operator starts pi or OpenCode, chooses a
scenario, supervises the tool calls, and inspects the resulting browser state and
artifacts. There are no automated unit, integration, browser, agent-evaluation,
scheduled or CI product test suites. Do not add an unattended prompt runner or
turn this checklist into scripted assertions.

TypeScript/compiler checks, builds and static package-publication safeguards may
still run in CI. They establish buildability, not product correctness. Releases
need a separately recorded manual review of the actual build being shipped.

## Private model-provider configuration

The repository does not choose or describe an upstream service. Any upstream
that OpenCode can configure through provider/model JSON can be used, including
OpenAI-compatible APIs and providers using other SDKs. No provider IDs, model
allowlist, endpoint, header names or upstream authentication scheme are hard-coded
in the launcher. Providers needing external credential files, plugins, ambient
cloud credentials or separate interactive login need their own reviewed setup;
this launcher does not automatically import those.

Store the complete OpenCode **provider/model configuration** in the secret
`BROWSER_MCP_TESTING_OPENCODE_CONFIG`: maintainers keep it as an Octomerge project
secret (set with `otti`, Octomerge's CLI), anyone else in their own secret manager. Treat the entire JSON
as confidential, including header names, URLs, routing identifiers and model
names—not just credential values. Do not put it in the repository or chat.

For example, create an owner-only JSON file **outside the checkout** in a trusted
editor. This illustrative shape uses placeholders, not a real service:

```json
{
  "provider": {
    "my-provider": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://provider.example/v1",
        "apiKey": "REPLACE_PRIVATELY"
      },
      "models": {
        "my-model": { "name": "My model" }
      }
    }
  },
  "model": "my-provider/my-model"
}
```

Choose the SDK/API dialect your provider supports (`@ai-sdk/openai-compatible`
for Chat Completions, `@ai-sdk/openai` for Responses, or another OpenCode-supported
SDK). Custom `options.headers`, provider-specific options and model capabilities
belong in the **private JSON**. Select only trusted SDK packages: they execute
code in the agent process; tool permissions are not an OS sandbox. Use credentials
with the narrowest available scope; a routing label does not imply credential
isolation.

Import/update the JSON without printing it or passing its contents in arguments:

```sh
node scripts/store-manual-agent-config.mjs /protected/opencode-provider.json
```

This helper imports through `otti set envs --from-env-file` into the Octomerge
project it runs in (`OTTI_PROJECT_ID`, else `browser-mcp`), verifies the stored
value privately, and deletes only its own
temporary import file/directory. The source file remains yours to protect or
remove. It never starts an agent or makes an inference request.

Supported top-level JSON fields are `provider`, `model`, `small_model`,
`enabled_providers`, `disabled_providers`, and optional `$schema`. Provider
objects pass through unchanged. `model` is required; `small_model` defaults to it
and enabled providers default to the configured provider keys. This deliberate
subset prevents private configuration from silently enabling shell tools,
plugins, other MCP servers, auto-approval, or sharing. Browser connection and
manual-review controls remain owned by the launcher.

Credentials can be literal values inside this one secret, or strings can use
OpenCode-style `{env:VARIABLE_NAME}` references. Only referenced variables are
loaded from the environment (or project secrets with `--r5d`) and expanded in
memory. Nested/unresolved interpolation (including in object keys or substituted
secrets) is rejected before OpenCode receives the configuration. No file
interpolation or command evaluation is performed. Import validates JSON shape and
storage, not the full OpenCode schema or provider/network compatibility.

Keep configuration away from prompts, screenshots, tool output, logs, tickets
and command arguments. Do not use `set -x`, dump environment variables, run
`opencode debug config`, or publish an agent's debug logs. Consult the private
operator record before rotating shared credentials. Removing details from the
current repository does not remove earlier commits or conversation copies.

## Prepare the actual product

1. Use a disposable browser profile and synthetic documents/accounts. Do not use
   daily-driver profiles, real customer data, or production administration pages
   as fixtures. Name and record resources you create; never clean by prefix.
2. Build the revision you intend to check (`bun run typecheck`,
   `bun run build:community` or `bun run build:managed`, and `bun run build:cli`).
   These are compilation steps, not tests. Start the real server and PostgreSQL
   following the [development instructions](../README.md#server-development),
   or use an explicitly approved staging server. Do not silently exercise an old
   published CLI while claiming to have checked unreleased source.
3. In another terminal start the real CLI with installed Chrome and its normal
   sandbox, for example:
   ```sh
   node cli/dist/main.js browser start --server http://localhost:3000 --profile manual-review
   ```
   Linux needs a display (a manually started Xvfb is acceptable); macOS needs
   installed Chrome. Do not disable sandbox, TLS verification or web security.
4. Open the printed pairing URL, authenticate to the dashboard, inspect the
   request and explicitly approve this profile. Confirm it appears connected.
   Create a short-lived, separate MCP token for this manual session. Do not use
   the runtime connection credential as an MCP token.
5. Supply the displayed MCP URL and token through environment variables or a
   secure local secret manager:
   `BROWSER_MCP_TESTING_MCP_URL` and `BROWSER_MCP_TESTING_MCP_TOKEN`.
   These are deliberately **not** copied from a personal browser or stored in
   the shared model-provider config. For a temporary token in Bash:
   ```sh
   read -r -p 'MCP URL: ' BROWSER_MCP_TESTING_MCP_URL
   read -r -s -p 'MCP token: ' BROWSER_MCP_TESTING_MCP_TOKEN; printf '\n'
   export BROWSER_MCP_TESTING_MCP_URL BROWSER_MCP_TESTING_MCP_TOKEN
   ```

## Launch OpenCode manually

Install an operator-reviewed OpenCode version (launcher prepared with 1.19.3):

```sh
npm install -g opencode-ai@1.19.3
node scripts/manual-agent.mjs --r5d
```

`--r5d` loads the private JSON directly from the project's environment secrets
without displaying it or passing it in command arguments. Outside Octomerge, inject
`BROWSER_MCP_TESTING_OPENCODE_CONFIG` from your secret manager and omit `--r5d`.
`OPENCODE_BIN` can select an already installed executable without changing a
shared/global installation.

The launcher creates a fresh private directory with isolated OpenCode config,
state, data and cache. Its on-disk config contains **no upstream configuration**:
it contains only manual-review controls and Browser MCP environment references.
The complete private provider settings are passed in the child process's
`OPENCODE_CONFIG_CONTENT` environment, not in a file or command argument. They
are still accessible to the same OS user/admin and OpenCode itself; OpenCode
may retain details in private state or diagnostics. This is not a secret vault
inside the running agent. Do not share its terminal/transcript/debug data without
reviewing it for provider details as well as credentials.

Only explicitly configured provider secrets and the MCP connection reach the
child—not all inherited database, GitHub or infrastructure credentials. The
launcher prints neither the model nor other upstream details. It starts
interactively without any prompt, test loop, assertions, automatic approvals or
automatic cleanup.
Browser tool calls require approval; general shell/filesystem tools are denied
by default. Give only the authority needed for the specific manual scenario.
The agent's transcript/cache can still contain browser content and short-lived
transfer URLs: keep the entire directory private. OS-admin-managed OpenCode
configuration can override ordinary settings; inspect organizational policy
before using a managed machine.

### Screenshot deadlines and diagnostics

The launcher uses a **60,000 ms MCP request timeout**. The server normally allows
45,000 ms for runtime work (including queue time) plus 5,000 ms broker reply grace;
client headroom also covers authorization and response delivery. A shorter client
timeout can hide a structured runtime failure. These are nested budgets, not a
promise that every end-to-end call completes in 60 seconds under network/DB stalls.
A client timeout does not cancel page effects; inspect runtime health before any
fresh action and never replay an uncertain mutation.

Owned Chrome enables `CDPScreenshotNewSurface`, matching the pinned Playwright
launch default, so background captures need not steal focus to obtain a painted
surface. There is no automatic focus, retry, or recovery fallback.

All screenshot modes bound Chrome's capture (a short-lived CDP session, layout
metrics and one `Page.captureScreenshot` with Playwright's clip/scale arithmetic)
to 15,000 ms. Chrome renders a capture whose longer side exceeds 2,000 pixels (or
the CLI's `--screenshot-max-edge`) scaled down to fit; viewport and full-page
captures are JPEG, crops PNG. Before the capture, the geometry stage waits at
most 1,000 ms for pending web fonts and reads the viewport size, scroll offsets
and document state; the full-page metrics stage reads the document size. These
reads run in a private isolated script world, as Playwright measures the
viewport, so page scripts cannot change the captured size (for example with
`innerWidth = 50000`) or make the read throw. Nothing runs in the page after
Chrome produced the pixels, so a long task that starts right then cannot hold
back their delivery. Capture regions are also
checked against Chrome's layout metrics and a fixed size limit. A capture that
times out keeps its CDP session until Chrome finishes it (at most two minutes),
so Chrome restores its capture emulation and any viewport override. These raw CDP
reads and the capture fail at once when the tab has crashed (Chrome would otherwise
queue them until a reload) or closed, as Playwright's calls do. Other CDP failures
of a live tab are reported as a changed document (`context_destroyed`), never as a
closed tab. Geometry and
full-page metrics still require a responsive renderer: the outer runtime deadline quarantines
unresolved work rather than pretending a raced promise was cancelled. Screenshot
upload is capped at 10,000 ms and the remaining runtime budget minus 1,000 ms for a
terminal response. Upload expiry does not trigger recapture or upload replay.

Screenshot failures report constant stage labels (`screenshot_prepare`,
`screenshot_geometry`, `screenshot_metrics`, `screenshot_capture`,
`screenshot_encode`, `screenshot_upload`, `screenshot_reply`) and elapsed timings.
The server separately labels failed post-processing `screenshot_delivery`.
`encode` is local buffer/base64/metadata work; Chrome's scaling and JPEG/PNG
encoding are part of `capture`. No raw Playwright exceptions, page text, URLs,
headers or stacks enter these diagnostics. Settled screenshot failures remain in
bounded, scope-filtered health `recent` entries. Connected/ready health after
such a failure is expected: it describes admission, not a successful screenshot
or a probe of Chrome capture.

Options:

- `--configure-only`: parse the private JSON and write only provider-free controls;
  no agent, inference or tests. This is not SDK or network compatibility proof.
- `--provider-only`: connect only the model for setup diagnosis; **not** browser
  E2E evidence.
- `BROWSER_MCP_TESTING_STATE_DIR`: parent directory for fresh session folders.

The checked-in launcher targets OpenCode because it has native remote MCP.
Pi is also acceptable for manual testing if the operator privately configures
their chosen provider and a trusted remote-MCP extension. Merely configuring pi's
model without Browser MCP tools is not an E2E check; no pi extension is installed
or assumed by this repository.

## Operator-driven scenarios

Pick relevant scenarios, type requests yourself, approve the expected tool calls,
and inspect results before deciding what to do next. Do not accept the agent's
summary as evidence without checking the underlying state. Record skipped or
unsupported cases rather than guessing.

- **Connection and controls:** ask for runtime health and tab inventory. Open a
  synthetic page, read controls, click/type using fresh refs, then inspect the
  changed state and a screenshot. Exercise menus, dialogs and navigation.
- **Document access:** open a synthetic PDF (including an extensionless URL),
  inspect capabilities, view rendered content, navigate Back/Forward/away. Try an
  innocuous internal page such as `chrome://version/` and an owned local document.
  Chrome interface limitations must remain explicit, not blanket policy denial.
- **CSS query versus ARIA representation:** use a synthetic page with a static
  `<body data-issue23-transfer="executed">`, heading/link/button, nested generic
  containers, hidden controls, and a synthetic password input. Compare
  `browser_read_page` query `body[data-issue23-transfer="executed"]` with
  `browser_inspect` of that exact selector, without a mutation between reads.
  Compare `html`, ancestor-qualified controls, flattened containers, hidden and
  missing selectors. Inspect `matchCount`, `returnedMatches`, `matches`
  (`inOutline`), `completeness.unrepresentedMatches`, `complete`, and guidance:
  visible DOM matches the outline leaves out get DOM-backed refs. Check
  selector/ref scopes stay bounded,
  `:scope`, child-frame bodies, open shadow roots, password masking, and
  match pagination/output limits. Record unsupported/skipped cases;
  never replay a prior mutation to resolve an observation mismatch.
- **Compact outlines:** on a MUI-heavy page (the MUI dashboard template, or an
  application built with MUI) and a few ordinary pages, compare
  `browser_read_page` with the previous runtime. The default outline must carry
  no boxes, indent one space per level, leave out unnamed `generic`/`group`
  wrapper lines and stop at 15,000 characters, and be at least a third smaller on
  the MUI page. Click several refs from it (a data-grid row checkbox, a column
  header marked `[cursor=pointer]`, a select and one of its options) and check the
  page's state. `interactive: true` and `filter: "interactive"` must list every
  button, link and field of the full outline (compare the refs) with the
  headings, dialogs, menus and table rows around them, and echo
  `interactive: true`; with `query` it must be refused before dispatch.
  `boxes: true` must add `[box=…]`, and a click at a box's center must land. On
  a synthetic page check `[cursor=pointer]`, `[focusable]` (tabindex,
  contenteditable, `<summary>`), a name containing ": " found by `query`,
  password masking, an iframe, and an open menu listed first. After a search or
  a scoped read, a click with `observe: {mode: "summary"}` must report only the
  lines that changed. A CLI without `outline-views.v1` must have `interactive`
  refused with `runtime_update_required`.
- **Boxes in frames:** on a synthetic loopback page with a same-origin iframe
  (with a border and padding) holding a cross-site iframe, a cross-site iframe
  whose document is scrolled, an iframe inside a translated container, one that
  is scaled with `transform` and one inside a scaled SVG (`viewBox`), each with a
  counter button, read with `boxes: true`, with the page unscrolled and
  scrolled. Click at the center of each frame button's box with `x`/`y`: its own
  frame's counter must increment, and nothing else. The scaled frames' lines
  must carry no box and be listed in `completeness.framesWithoutBoxes`
  (`transformed`), and so must a frame inside a scaled one read alone with
  `frames` or a ref `scope` (an empty `framePath`). A `query` must report the
  same page boxes in `matches`, also for DOM-backed refs (a text span) in
  frames; a `frames` read and a ref `scope` inside a frame too. Outlines
  without boxes, and search rows, must be byte for byte the same as before.
- **Summary observations across documents:** on synthetic loopback pages A and B
  (B with a counter button, a `pushState` button and a link to A), read A,
  navigate to B, find B's counter with a `query` and click its ref with
  `observe: {mode: "summary"}`: the observation must be B's whole outline with
  `baselineAvailable: false` and an empty `removed`, never lines of A. Read B and
  click again: only the changed lines, also after a search or a scoped read of B.
  `browser_navigate` with `observe`, a click on a link with `expectNavigation`,
  `browser_history` back to a page restored from the back/forward cache, a reload
  and a page that navigates itself after the read must each give the new
  document's whole outline, and the next summary on it only its changes; a
  `pushState` that changes the page gives a summary. On a page whose outline is
  longer than `maxChars`, a full observation's `removed` must hold only the lines
  the action changed, whole.
- **Screenshot failures:** begin with one small static-page viewport capture, then
  compare crop/full-page and iframe/open-shadow/focus sequences if needed. In an
  owned fixture, a deliberately pending web font now delays a capture by at most
  one second instead of exercising the capture timeout;
  inspect the actual structured result and subsequent health, not just the agent's
  summary. Record each attempted mode and whether an image was delivered. Do not
  infer the original issue's cause from a synthetic fault. For deliberate upload,
  renderer or connection stalls, preserve explicit recovery approval and the
  no-replay contract.
- **Screenshot coordinates:** set a viewport wider than 2,000 pixels (for example
  `browser_set_viewport` 2560×1323) on a synthetic page with buttons near every
  edge. The delivered image and the screenshot's `width`/`height` must agree and
  fit 2,000 pixels (or the CLI's `--screenshot-max-edge`). Ask the agent to click a
  visible button at coordinates read from the image with its `screenshotId`, then
  from a crop; each click must land on that button. After a scroll, reusing the
  `screenshotId` must be refused before dispatch (`screenshot_stale`, retry-safe),
  not reported as an unknown outcome.
- **Element screenshots and screenshot files:** on a synthetic loopback report page
  with a chart below the fold (an SVG or canvas of known colors), a chart in an
  iframe and a sticky header, ask the agent to save the chart as a file. It should
  read the page and call `browser_screenshot` with the chart's ref and `deliver:
  "file"`, without `browser_run_js`, secret exports or a second browser. Fetch the
  link with `curl --fail --output`, compare its size and SHA-256 with the result,
  and check the image's pixel size (`file.width`, `height`; twice the CSS size at
  device pixel ratio 2) and colors at known points. A second GET must fail with
  `410 link_used`, and `browser_create_download {resourceUri}` must reissue the
  same bytes. Check `deliver: "both"` (an image plus the file, and a click through
  the image's `screenshotId` landing on the chart), a selector, a frame ref, an
  element taller than 4,000 CSS pixels (`truncated`), `--screenshot-max-edge`
  (images only) and the refusals: a stale ref (`ref_stale`), selectors matching
  nothing or several elements or not parsing, a hidden element, an element that
  keeps moving (`screenshot_target_unstable` after five seconds), an image over 5
  MiB (`screenshot_image_too_large`, while `deliver: "file"` works) and a file over
  20 MiB. Combining `ref`, `selector`, `crop` and `fullPage` must be refused before
  admission, and an older CLI must refuse `ref`, `selector` and `deliver` with
  `runtime_update_required` instead of returning the viewport.
- **Code editors: click and type like a person:** on a synthetic loopback page that
  shows a Monaco editor (its default EditContext input; also with word wrap, which
  gives that input a ref, and with `editContext: false`) and its model value, ask
  the agent to replace the editor's code by clicking and typing, without selectors
  or `browser_run_js`. A ref click on the editor's input (Monaco's hidden textarea
  when only it has a ref) must land on the editor and report `standIn` and
  `focused` or `focusedElement`; `ControlOrMeta+A` and `browser_keyboard_type` must
  replace the model's text, with `focused` and the editor note in the result.
  Compare the page's model value, and a screenshot for multi-line text that the
  editor indents or closes brackets in. On the same input, `browser_form_input` and
  `browser_edit_text` `replace` must be refused at once with nothing changed
  (`not_a_form_field`), `browser_select_text` must return
  `selection_unsupported_editor`, and `browser_inspect` must report `input` and
  `pointer`. A ref read before a reload must be refused at once (`ref_stale`), not
  after a five-second wait. Repeat in a same-origin iframe, with CodeMirror 5, Ace
  and CodeMirror 6, and on a live page such as the Monaco playground. On a controls
  page, checkboxes styled as a transparent input over a drawn box and as a visually
  hidden input beside its label must change through `browser_form_input` `checked`
  and through a ref click (the page records trusted events), a button behind a
  fixed cookie banner must fail with `target_not_actionable` naming the banner in
  `cover`, and be clicked once the banner is gone, a button clipped to nothing must
  fail as hidden, and a click without target in a fresh tab must be refused with
  `pointer_unknown`. Compare a runtime without this support: its ref clicks on the
  editor's input time out with `execution_timeout`.
- **WebMCP tools and read-only scripts:** on a synthetic loopback page whose
  outline is longer than 6,000 characters and that registers WebMCP tools with
  `document.modelContext.registerTool` (returning MCP's single text block with
  JSON text, a string, an object, two text blocks, and an exception; one that
  changes the page without `readOnlyHint`; one registered a moment after load; one
  name registered by the page and by a same-origin frame), ask the agent to call
  tools by name without listing them first. `{content: [{type: "text", text:
  "{\"a\":1}"}]}` must show `{"a":1}` as its own text block, unescaped; an object
  must be in `output`, with page keys such as `runtimeTabId` left as they are; a
  read-only tool's result must carry no observation unless one is asked for; the
  summary after the page-changing tool must list only the lines that changed, not
  the outline below them, and must not say it was cut when nothing was. An
  unknown name, the name both frames register and an old toolId must be refused
  with `registeredNames`, `candidates` and `stale_webmcp_tool`, and the page's own
  call log must show that nothing ran. Have the agent read an API with
  `browser_run_js` `intent: "read"`: a returned string or JSON text must appear
  verbatim, results must not repeat `intent` or `reason`, a failing read script
  must be a definite failure with `retrySafe: true`, and `pageState.lastAction`
  must not record it. Compare a runtime without this support
  (`runtime_update_required` for `name` and `intent: "read"`).
- **WebMCP tools of frames:** on a synthetic loopback page whose main document
  and a same-origin iframe register WebMCP tools while loading (the frame one of
  its own and one name the page registers too, and a frame the page adds a moment
  after loading another), opened with `browser_open_tab`: `browser_webmcp_list`
  must list every frame's tools without a reload, a call by the frame's tool name
  must run in the frame (its own call log says so), and the shared name must be
  refused with `webmcp_tool_ambiguous` and both toolIds. Open the same page from a
  `target=_blank` link, so the page opens the tab: the first `browser_webmcp_list`
  there must list the main document's tools with `frameToolsMayBeMissing: true`
  and its `note`, a call by the frame's tool name must be refused with
  `webmcp_tool_not_found` and `frameToolsMayBeMissing: true`, and after a
  `browser_history` reload every frame's tools must be listed without the flag. A
  page without frames, or with only a cross-site frame, carries no flag; a tab
  whose first action is `browser_navigate` lists every frame's tools of the new
  page; `browser_events` and `browser_handle_dialog` answer at once in a tab that
  opened with an alert. Compare a runtime without this support: it lists only the
  main document's tools until a reload and calls the shared name in the main
  document.
- **Targets, query matches and DOM-backed refs:** on a synthetic loopback page
  shaped like a React + MUI data table (rows that open a run page on click
  without a link role, each name in a `span` inside its cell), with two "Save"
  buttons, a button only one of two copies of which is hidden, a button that is
  only hidden, a button that appears after a second, a password field, a div
  grid, a same-origin and a cross-origin iframe with a row each, and an event log
  that records trusted clicks, check: a text query for a row's name returns
  `matches` with a DOM-backed ref (`inOutline: false`) that `browser_mouse_click`
  accepts, opening the run; the same in both iframes (`f<n>d<n>` refs); after a
  navigation or a re-render that replaces the rows, the old ref is refused at once
  with `ref_stale`, and a new query gives a new ref. `browser_mouse_click` with
  `target: {"role":"button","name":"Save"}` clicks the one Save button of a page
  (the log says so), and with two visible ones is refused with `target_ambiguous`
  and `candidates`, nothing clicked; a hidden-only target waits five seconds and
  is refused with `target_not_found` and same-role candidates, a delayed button is
  clicked once it appears, and an unparsable selector is `target_invalid`. Repeat
  with `browser_hover`, `browser_form_input` (`label`), `browser_edit_text`,
  `browser_select_text`, `browser_scroll`, a batch whose ambiguous step stops it
  with `not_dispatched`, and with DOM-backed refs in `browser_inspect`, a
  `browser_read_page` scope and a `browser_wait_for` target. A password field's
  match `value` must read `[redacted]`. With a CLI without `action-targets.v1`, the
  server must refuse `target` and a DOM-backed ref with `runtime_update_required`.
  Ask a model-driven agent to open a row and to click a button by name without
  reading the whole outline, and check which arguments it chose.
- **Pointer actions in a tab nobody sees:** on a synthetic loopback page with a
  `target=_blank` link, a counter button that counts trusted clicks, a checkbox, an
  element that shows a tooltip on hover and counts trusted `mouseenter`s, a drag
  pad that counts pointer moves while pressed, a button 3,000 pixels down, and a
  line showing the page's `visibilitychange`, `focus` and `blur` events: open it in
  the tab in front, click the counter a few times, then click the link so the new
  tab comes to the front. Time ten clicks in the opener by ref and by `target`, a
  hover, `browser_form_input` `checked`, `browser_scroll` to a ref and with the
  wheel, `browser_drag` (ten steps), `browser_move_mouse` and a positional click,
  and compare with the same calls while the opener was in front and with the
  previous CLI (which took one to two seconds a click there, a drag about twelve).
  Repeat with a tab opened by `browser_open_tab` and a button in a cross-site
  iframe. The page must count every action, report no visibility change, focus or
  blur, and a capture of the screen (not of the tab) before and after must show
  the new tab still in front, with no capture indicator on the opener's tab. A
  dashboard live view of the opener must keep streaming while actions run.
- **Iframes that the page covers:** on a synthetic loopback page with a
  same-origin and a cross-site iframe, each with a counter button, and buttons
  that put an overlay over both iframes, a bar over the frames' top only, and
  remove them; and on a page whose same-origin iframe holds a cross-site iframe
  and a button that covers it with an overlay of that outer frame: click each
  frame's button by ref, and hover one, under the overlay. Each must be refused
  as `target_not_actionable` with `reason: "covered"`, the overlay as `cover`
  and `retrySafe: true` (no unknown outcome), and no counter may change. With
  the bar only, and after removing the overlay, the clicks must land as fast as
  before.
- **Iframes with borders and padding:** on a synthetic loopback page with
  cross-site iframes that have the default border, a 3 px border, `padding: 40px;
  border: 2px solid`, and no border, a same-origin iframe with border and
  padding, and a padded cross-site iframe that holds a padded iframe of a third
  site, each with a small button, a hover target, a checkbox, and a draggable
  with its drop zone: in a tab behind another and in the front tab, click the
  button by ref, hover the target, `browser_form_input` `checked`, drag by refs,
  take `browser_screenshot` with the button's `ref`, and click at x/y at the
  center of the button's box from `browser_read_page` with `boxes: true`. Every
  action must land in every frame, and the screenshot's `element` must equal the
  outline's box.
- **Waits and screenshots in a tab nobody sees:** on a synthetic loopback page
  behind a tab it opened, with buttons whose effect comes 300 ms after the click
  (shown by a timer, in an animation frame, when a 200 ms CSS animation ends, a
  toast removed when its 200 ms fade ends, a fetch) and an element 2,600 pixels
  down: time `browser_wait_for` (`text`, `textGone`, `target`, `networkQuietMs`)
  and a click's `expect` after each trigger, in front and behind. Then let the
  page animate with nothing drawing it (a CSS animation, then two seconds without
  calls) and time an element screenshot below the fold, a viewport screenshot,
  and a wait for a change a key press makes in an animation frame. The previous
  CLI took about 1.35 s for the animation and transition waits behind (0.5 s in
  front), about 4 s for the element screenshot, 0.9 s for the viewport one and
  0.8 s for the key-press wait; each should now take about as long as in front,
  with the new tab still in front.
- **Observation timing:** in a synthetic page, apply a control's result after a
  delayed server response, after a full-page form submission and right before a
  multi-second long task. Compare `pageState` (`capturedAt`, `navigationPending`,
  `pendingRequests`, `lastAction`) across the post-action observation, screenshots,
  `browser_run_js` and `browser_wait_for`. A screenshot requested just before the
  long task must not arrive after it still showing the earlier state. Also check
  that `pendingRequests` returns to 0 after navigating away from a page with a
  long poll or event stream and after removing a cross-origin iframe with a slow
  request, while a `pushState` navigation keeps counting its document's fetch;
  that `lastAction` ignores refused or stale-coordinate actions; and that a page
  overriding `innerWidth`/`innerHeight` or a throwing `document.readyState` getter
  changes neither the capture size nor a `browser_run_js` result.
- **Refusals before dispatch and attachments:** on a synthetic page with a
  single-file input, a `multiple` file input, a text field and a button behind a
  fixed banner, check that each refusal is definite (`retrySafe: true`) with its
  own code and a constant message, and that the page received nothing: a click
  with a stale `screenshotId`, a point outside the image and a click without a
  target in a fresh tab; a crop larger than the viewport
  (`screenshot_crop_outside_viewport`); `browser_upload_files` with a staged file
  that is not ready, an unknown file ID, a selector that matches nothing,
  several elements or the text field, two files for the single-file input and an
  old `chooserId`; a batch whose second step is refused (`not_dispatched`, later
  steps not run). The click on the covered button must still report `unknown`.
  After a successful attachment the page's `change` handler ran and the next
  observation shows `pageState.lastAction.operation: upload_files` with a small
  `msBeforeCapture`; after the refusals `lastAction` is unchanged and the staged
  files still attach.
- **Versions:** the MCP `initialize` response's `serverInfo.version`,
  `browser-mcp --version` and `browser status` equal the root and CLI
  `package.json` versions, for a built server and from source.
  `bun scripts/check-release-versions.ts` passes, and fails for another version
  or after one declared version is changed.
- **Tool listing, batches and expectations:** print what `tools/list` serves with
  `bun scripts/measure-tool-catalog.ts`, then list tools from a client that
  declares MCP Apps support (`io.modelcontextprotocol/ui`) and from one that
  does not, on both protocol eras: only the first may list `browser_watch_ticket`
  and `browser_session_end`, and both must stay callable by name. Ask the agent to
  fill a synthetic form and click Save in one `browser_batch` with `observe` and
  an `expect` on the result text, and to follow a link with `expectNavigation`.
  Send batches with an unknown action, an argument of the wrong type or an
  unknown one, and `expect` without `observe`: each must be refused before
  anything is dispatched, naming the step (`steps/N` or `steps[N]`) and the
  argument. After shortening tool descriptions or the server instructions, have
  a fresh agent session do everyday tasks with only the served catalog (save a
  form and confirm the result with `expect`, find a table row and give a link to
  its downloaded file, wait for a "Loading" text to go, call a page's WebMCP tool
  by name): it must choose fitting tools and arguments, sending `observe` as an
  object.
- **Waits and argument errors:** on a synthetic loopback single-page app whose
  button shows "Saving…" and starts fetches and XHRs (one short, one taking about
  1.5 s, one sent 100 ms after the click) before showing "Saved", and which keeps
  a long poll and an `EventSource` open, ask the agent to click and wait until the
  page has settled, without naming an argument. `browser_wait_for {text: "Saved"}`
  and `{textGone: "Saving"}` must match once the text appears or disappears;
  `{networkQuietMs: 500}` sent right after the click, and `expect: {networkQuietMs:
  500}` with `observe` on the click, must return only after the delayed requests
  finished, with `network.pending: 0` while `pageState.pendingRequests` still
  counts the long poll and the stream (`network.longLived`). On a page that polls
  every 300 ms the wait must time out with `wait_timeout` and `network.busyUrls`,
  and match with `ignoreUrls`. `timeoutMs: 120000` must wait at most 25 s and say
  to repeat the call; `time: 2` must pause two seconds. Send the wrong shapes that agents sent (a
  top-level `condition`, a string `query`, `expect: {type: "url_change"}` with a
  top-level `timeoutMs`) and a batch step with action `click`: each must be refused
  before dispatch (`rejectedBeforeAdmission`) with one short message that names
  the argument and the shape to send instead. Send optional arguments as `null`
  (`browser_mouse_click {tabId, ref, x: null, y: null}`, the same as a batch step,
  and `budgetMs: null`): they must be admitted like the calls without them, while
  a required argument sent as `null` (`tabId`, a step's `ref`) must be refused
  naming it.
  With a CLI from before
  `wait-conditions.v1`, `text` waits must still match and `networkQuietMs` must be
  refused with `runtime_update_required`.
- **Original bytes:** trigger one actual website/viewer download. Ask for its
  retained download and a transfer link; retrieve it once and inspect it locally.
  Compare expected bytes/hash manually. Viewer text/HTML/print export is not the
  original PDF. Never copy cookies or automatically replay an expired transfer.
- **Several files at once:** on a synthetic loopback page, ask the agent to save
  12 files with one `browser_run_js` (`r5dCreateArtifact`), including two with
  the same name, one that differs only in case, a long and a non-ASCII name, and
  one whose name holds shell characters such as `$(…)`, backquotes and quotes.
  The result must carry a link per file and `bundle`, and its text one shell
  command. After an ordinary turn the agent runs that one command: every file must
  land in the new `browser-mcp-<id>` directory under its `bundleName`, with the
  size and SHA-256 that `resources[]` reports, and nothing in a file name may run.
  The same command run again must fail with HTTP 410 without touching the
  directory. Once the links have expired (5 minutes), one `browser_create_download`
  call with `bundle.reissue.arguments` must return new links and a working
  command, without rerunning the script. Also check an export of several assets,
  a reissue that names a resource that is gone (`unavailable`), and that a
  Chrome-download link still expires after 60 seconds.
- **Upload grants that end unused:** stage uploads of one byte or more and of
  zero bytes with `browser_create_upload`. Let one of each expire without a PUT,
  one of each after a PUT refused for a wrong `Authorization` header, send a
  zero-byte upload five bytes, send a larger one too few and too many bytes,
  cancel one of each that waits for its PUT by `resourceId` and one by
  `transferId`, and stop the CLI while one waits. The server's log must show no
  error or stack for any of them. `browser_transfer_status` must report every
  unused upload (`resourceId`) failed, zero-byte ones too, and `browser_upload_files`
  must refuse them (`upload_not_ready`); expired grants (`transferId`) must be
  failed with reason `expired`, failed PUTs failed with reason `failed`, and
  cancelled grants cancelled with reason `revoked`, also by `resourceId`. Uploads
  with a correct PUT, a zero-byte one with an empty PUT included, must become
  `ready` and attach with the file's SHA-256. A Chrome download (one of a few
  hundred KB and an empty one) and a secret export must still arrive whole; a
  download link whose bytes never come answers 410 (`link_expired`, `link_revoked`
  or `link_failed`), not an empty file.
- **Failed download capture (Linux and macOS):** use the actual build and a dedicated profile with synthetic bytes. For a deliberately slow fixture response, an operator may briefly suspend only the exact disposable CLI process (not Chrome or its process group), let Chrome complete, remove read permissions from the exact manifest-owned completed file, then resume that same CLI and inspect the source-open diagnostic and source presence. Keep suspension shorter than the relay deadline. Changing a partial file's permissions did not reliably induce failure in the Linux review; inspect the actual outcome. Restore the same completed file's permissions and explicitly request `browser_retry_download_capture` for the same ID; verify matching bytes/hashes and the fixture's request count has not increased. Separately exercise source disappearance, unsafe symlink/non-regular-file refusal, cancellation, five-minute expiry, tab/session revocation, retry overlap and quota rejection. Inspect that unmeasured sizes/hashes are omitted, no failure is ready, original expiry does not extend, and cleanup releases accounting only after verified absence. For a deliberate unremovable spool leaf, observe fail-closed owned-browser shutdown; restore only your exact fixture permissions before final cleanup. Inspect public metadata for paths, URLs, arbitrary exceptions or private content and redact all capabilities. These are operator-selected scenarios, not a scripted assertion suite.
- **Concurrency:** use two manually operated agent sessions with separate scopes.
  Deliberately overlap ordinary work. Observe FIFO settlement, bounded queue
  refusal, cancellation before dispatch, and stale-document rejection. Verify
  that discarded mutations never run. Health should remain independently usable.
- **Uncertain outcomes/recovery:** only in an expendable profile, deliberately
  block an operation and inspect health. Confirm no automatic replay. Explicitly
  approve recovery only for the owned blocked tab; check the exact result.
- **Back and forward:** on a synthetic loopback page A with a link to page B
  (with a click counter and a text field that show whether a page kept its
  state), navigate to B, then `browser_history` back and forward, with and
  without `observe` and `expect: {url}`. Each must return within about a second
  with `navigation.restoredFromCache: true` and the kept state, and `expect` must
  match. `browser_wait_for` `loadState` and `url`, a click on a button that calls
  `history.back()` with `expectNavigation`, and same-document entries
  (`pushState`) inside the restored page must not wait. A page Chrome does not
  cache (one that answers 404, or a `Cache-Control: no-store` page that sets a
  cookie; Chrome 157 does cache pages with an `unload` handler) loads again:
  `restoredFromCache: false` with its `responseStatus`. Back without an entry
  returns `dispatched: false`, `code: no_history_entry`. After several restores, read
  the restored B and click a button by its ref, by `target`, and a span in a
  table cell by its DOM-backed ref: each click must land, and a ref printed
  before the restore must be `ref_stale`. With a same-origin and a
  cross-site iframe on B, each holding a counter button and a text field, and on
  a page whose same-origin iframe holds a same-origin and a cross-site iframe:
  after several restores, reading the restored page must show every frame's
  content with refs and no `unavailableFrames`, and clicking each frame's button
  by ref must land, the counters keeping their state (no reload). Forward to the
  nested page must return at once with the page's own URL and title. Then follow a link
  inside the same-origin and inside the cross-site iframe (and a form,
  `pushState` in a frame), and go back twice and forward twice: each call must
  return within about a second with `navigation.frame: "child"` and
  `urlChanged: false`, and a read must show each frame on the expected document.
  Page entries (including restores and a main-frame `pushState`) must report
  `frame: "main"` as before, a 404 page its `responseStatus`, the last entry
  `no_history_entry`. Give B a `pageshow` handler
  that adds a line above both iframes, so that a restore moves them, and click
  each frame's button by ref after a restore, ten times in a background tab and
  ten times in the front tab: every click in the cross-site frame must land in
  well under a second, as in the same-origin frame. Hover, a click into a text
  field followed by `browser_keyboard_type`, `form_input` `checked`, a double
  click, a button below the frame's fold, one in a frame inside it, and a click
  while the page is scrolled past the frame must reach it too; under an overlay
  of the page the click waits and is then refused as `covered`, with nothing
  dispatched. On a B whose
  cross-site frame records hovers, wheel scrolling, a mouse-event drag and HTML
  drag and drop, after each restore: click at x/y at a button's page point in
  that frame (its iframe's box, the iframe's border and the button's box), click
  at the last pointer position, move the mouse over the hover target, scroll the
  frame's scroller with the wheel at a point, and drag inside the frame (mouse
  events, HTML drag and drop by from/to and by refs), ten restores behind
  another tab and five in front: each must land. The takeover's pointer input
  there (a tap, a hover, the wheel, both drags) must land too.
- **Crashed tabs:** with two synthetic tabs, crash one renderer: CDP `Page.crash`
  on that target only, or kill exactly its renderer process. `browser_list_tabs`
  must return at once with both tabs, their windows and titles, and `crashed:
  "renderer"` plus `recovery` on the crashed one; runtime health must stay
  `ready`, not quarantined. On the crashed tab, `browser_run_js`,
  `browser_navigate`, `browser_history` back, `browser_read_page` and
  `browser_screenshot` must be refused at once with `tab_crashed` (retry-safe,
  nothing dispatched), while `browser_events` and the other tab keep working.
  `browser_history` reload must reload it in place and leave it `crashed:
  "reloaded"`: screenshots work again and page actions are still refused, as after
  a reload by the user. `browser_open_tab` must stay fast while the last tab is
  crashed, and `browser_close_tab` must close the crashed tab. Crash a cross-site
  iframe's renderer instead: the tab reports `crashed: "frame"`, screenshots,
  scripts and clicks keep working, `browser_navigate` is refused, and outlines
  fail until a `browser_history` reload. Kill a tab's renderer during a long
  `browser_run_js`: the call must end at once with `tab_crashed` and an unknown
  outcome.
- **Profiling and error stacks:** on synthetic loopback pages with a slow button (a
  busy function and a loop that forces layouts), a leaking button and a page that
  logs an Error, throws from a timer, rejects a promise and throws a string, record
  `browser_profile` `cpu`, `trace` and `heap` around the clicks: the summaries must
  name the page's own functions with their script lines, the click's latency and
  the leaking line. Fetch a recording with `browser_create_download {downloadId}`,
  compare its SHA-256, look for a query value of the page's script URLs in it
  (there must be none), and check that a second GET is refused with 410. A second
  recording of the tab, a second trace in the same Chrome and an unknown
  `recordingId` must be refused before dispatch. A recording must stop by itself at
  `maxDurationMs`, end without a file when the tab is handed to the user, and go
  with its agent session. In a crashed tab a trace still returns, and a CPU profile
  fails after at most 20 seconds with the runtime `ready`. Compare
  `browser_performance_metrics` before and after a click, and read
  `browser_diagnostics`: names, throw sites and stacks with 1-based positions, no
  query values. A CLI without the operations must have both tools refused with
  `runtime_update_required`, and a read-only token with `insufficient_scope`.
- **Opening tabs beside a blocked tab:** on a synthetic loopback page with
  `target=_blank` links, open a page that shows an `alert()` when it has loaded,
  so that it is the most recently opened tab, and call `browser_open_tab`, also
  with `disposition: "window"`: each must return in well under a second, the new
  tab in the window it would open in otherwise, and `browser_events` in the alert's
  tab must still report the dialog open. The same with a tab whose renderer is
  busy (a script loop after loading) or crashed (`browser_navigate` to
  `chrome://crash`) opened last, and in a browser session's Chrome. Compare a
  runtime without this change: 10 seconds beside the alert and the busy tab.
- **Authority/lifecycle:** inspect refusal from another scope for an owned tab,
  popup/download ownership, local pause/resume, token revocation, reconnect and
  stop/restart. Do not infer hostile-client isolation from tab coordination.
  With two MCP tokens, end one session and list its retained tab from the other.
  Tab results (`list_tabs`, `open_tab`, `navigate`, `history`, a dialog's
  `originalActionJson`) must not contain `ownerSessionId` or any token, session
  or runtime instance identifier; ownership appears only as the relative `owner`. Open a temporary tab,
  navigate it, go back, forward and reload it, and let a page that shows an alert
  while loading hold `browser_open_tab` and `browser_navigate` until
  `browser_handle_dialog`: every `tab` in these results, and the one in
  `originalActionJson` (with the public `tabId`), must report `retention:
  "temporary"` and `owner: "this_session"`, as `browser_list_tabs` does; a
  retained tab reports `retained`, a handed-off or user tab `user` and `user`. Open a temporary tab at an
  address that does not answer (a closed loopback port) and at one that answers
  only after more than 20 seconds: each `browser_open_tab` must fail with an
  unknown outcome and still carry the new tab in `tab` and `tabId`, `temporary`
  and `this_session`, as `browser_list_tabs` lists it; `browser_tab_lifecycle`
  cleanup closes it, and so does the end of the agent session. The same in a
  browser session's Chrome; an address that answers with an attachment still
  opens its tab and downloads the file (`downloadStarted`).
- **Tabs after a restart:** on a disposable named profile, have the agent open
  retained and temporary tabs, a tab in a new window, a fragment URL, a local
  file, an internal page and an unreachable URL, and close one tab. Stop with
  Ctrl-C in the CLI's terminal (it reaches Chrome too), then start the same
  profile: the web and file tabs must come back once each and in order (count
  the fixture's requests), as user tabs with new IDs, without the closed tab, the
  internal page or an extra blank tab. Repeat with `stop`, with closing the last
  window (closing one of two windows must forget that window's tabs) and after
  killing Chrome (no "Restore pages?" offer afterwards). A synthetic page that
  reports from its first script whether `navigator.serviceWorker.register` and
  `CredentialsContainer.prototype.get` are native must report both wrapped after
  reopening, and a reopened page that downloads on load must leave its file in the
  private spool. Also check `--no-restore-tabs`, `--ephemeral`, Ctrl-C while tabs
  reopen (`open-tabs.json` must stay byte-identical), an unsafe or invalid
  `open-tabs.json`, an Incognito window (its tabs must not be saved), a saved page
  that shows an alert while loading (the tabs after it must still reopen), and
  Chrome's own "Continue where you left off" setting (no duplicates, and the
  startup notice).
- **Browser sessions:** on a disposable named profile and a synthetic loopback
  sign-in fixture with a session-only and a persistent sign-in cookie, have the
  agent create browser sessions "alice" and "bob", open a tab in each and sign
  each in as a different user: both must stay signed in at once, something alice
  sends must reach bob, and the default session's tab on the same site must stay
  signed out. `browser_list_tabs` and tab results must carry `browserSession`, a
  `target=_blank` link must open in the same browser session, and page reads,
  clicks, typing, screenshots, a download (its file in that session's private
  spool, never `~/Downloads`), an upload and a JavaScript dialog must work in a
  session tab. From a second MCP token, list the browser sessions and open a tab
  in "alice": it must be signed in. Check the refusals: a duplicate name (any
  case), a 21st browser session, "default" as a name, ending the default, and an
  unknown name. End "bob" from the second token while the first holds a bob tab:
  bob's Chrome processes and directory must be gone, and the first token's next
  action on that tab must be refused with `browser_session_ended` (then
  `tab_not_found`). Stop with Ctrl-C while alice has a tab open and start again:
  alice must still be signed in, including the session-only cookie, with no page
  reopened in her Chrome. Quit a session's Chrome (SIGTERM): the terminal must say
  so and the next tab must start it again, still signed in. Close all tabs of a
  session signed in with a persistent cookie and wait 10 minutes: its Chrome must
  stop, and its next tab must start it again, signed in. Also check an old CLI
  (`runtime_update_required`, nothing opened in its default session), an
  ephemeral profile (its sessions deleted at stop), an invalid `sessions.json`
  (the CLI starts without browser sessions) and `recover` after killing the CLI
  with SIGKILL while a session's Chrome ran.
- **Local resume status:** on an approved disposable profile, inspect `status`,
  `pause`, the immediate `resume` response, and subsequent `status`. Resume should
  acknowledge `reconnecting`/unpaused, not stale `paused` or premature `connected`.
  Check repeat resume while already connected (no state downgrade), and while
  the disposable server is unavailable (unpaused, not falsely connected).
  Manually request a remote observation while paused (refused/offline), then
  after local resume and reconnection (admitted); remote calls must not remove
  the local pause. Preserve a separate running profile and compare its instance
  and health before/after local controls. Record which timing/race cases were
  actually observed; do not infer them from later connected status.
- **Local socket paths:** with exact disposable HOME manifests, compare a short
  real private HOME, the supported pathname-byte boundary, and overlong ASCII
  and non-ASCII paths. Inspect startup and local status/pause/resume/stop/recover.
  Over-limit paths should fail before Chrome/pairing or runtime artifacts; compare
  UTF-8 bytes, not character count. Check sanitized stage/reason output, retained
  profile data after failure, and an independent running profile. Never move a
  live profile or guess/delete truncated socket names. See [path limits](native-cli.mdx#local-control-path-limits).
- **Dashboard/live view:** manually inspect login/device approval, credential
  display and revocation, responsive layout and offline errors. Live view must
  require local opt-in and stop when disabled. Inspect actual pixels, not just a
  connected socket. Exercise both editions/platforms when affected.
- **Command-line sign-in:** with a freshly packed and installed
  `browser-mcp-client`, run `login --mcp-url` for a disposable browser and check
  that stdout and stderr hold only the approval page and the code, never a token
  or the verifier. On `/pair`, enter the code as the browser's owner and check
  the browser name and ID, client name, scope and exact token expiry, then
  approve: the connection file is mode 0600 and holds a `mcpr_` token, `tabs` and
  `read` work, and `open`, `click` and `js` exit 3 with `insufficient_scope`
  while the page stays unchanged. Deny a second request, let a third expire (or
  move its expiry in a disposable database) and poll a redeemed one again: no
  token in each case. Another account must not find the code, and the token must
  be refused on another browser's MCP URL. Check that repeated wrong codes and
  fast polls are refused (429), that `--scope full` asks for explicit consent,
  and that token logins (`--with-token`, piped stdin, `--token-file`) still work.
- **Takeover:** in the dashboard Watch page and in an MCP Apps host, take control
  and give it back; ask the agent to hand a synthetic fixture tab over with
  `browser_takeover` and to wait with `browser_takeover_status`. While you hold
  the tab, check that the agent's actions and observations on it are refused
  (`user_in_control`) and that its other tabs and the pinned stream behave. In the
  fixture, check clicks (with modifiers, double-click, right-click coordinates),
  typing into ordinary and password fields, paste and non-ASCII text, Tab, a
  shortcut such as select-all, wheel and touch scrolling, drag and drop, and
  `confirm`/`prompt` dialogs answered in the viewer; then let the agent inspect the
  page's own record of what arrived. Ask for control back while you keep control,
  while you stay idle (20 seconds) and with no viewer open (about 10 seconds,
  and a viewer reload must not grant it). Open a pop-up from the controlled tab:
  live view and input must follow it, the agent must be refused on it, and both
  must return to the opener when it closes. Take control while the agent types
  into the tab (its action finishes first, then your input applies), and close
  the viewer while holding a mouse button (it must be released). Also pause/resume the
  runtime, stop live view, close the tab at the host and restart the CLI during a
  takeover, and compare a runtime without takeover support and one without
  `--live-view`. To check that queued agent work is refused, take control while an
  admitted action waits in the runtime queue behind another, and confirm the page
  never received it.
- **Handing over a tab with an open dialog:** on synthetic loopback pages that
  open `alert()`, `confirm()` and `prompt()` on load, one that asks for a passkey
  after a click, one behind HTTP Basic authentication (the page itself and an
  iframe of it), and one without any dialog, hand each tab over with
  `browser_takeover`. Its own result must already report the dialog
  (`takeover.dialogOpen: true`, with `passkeyPromptOpen` or `httpAuthOpen` for
  those) as `browser_takeover_status` does a second later, and `false` for the
  page without a dialog; compare the call's duration with and without a dialog.
  With a live viewer open (the dashboard's Watch page), the result's guidance
  must name the passkey prompt or the sign-in. Repeat with the previous release's
  CLI, and once with the CLI process stopped (`kill -STOP`) during the call: it
  must answer after about a second with what the server knew, and report the
  dialog once the runtime continues (`kill -CONT`). Take each tab back with
  `browser_takeover_reclaim` (no viewer: after about 10 seconds) and dismiss its
  dialog with `browser_handle_dialog`.
- **Takeover from a touch screen:** open the Watch page, and the MCP App inline at a
  390 px width and in full screen, in a phone-emulated Chromium (Playwright's iPhone
  profile: coarse pointer, real DevTools touch events, not mouse events) and take
  control of a synthetic fixture tab that records what arrives. Touch and hold, then
  drag: a slider CAPTCHA-like control, an `<input type=range>`, an HTML drag-and-drop
  list and a list sorted on mouse events must move as with a mouse, and a
  press-and-hold button must see the hold; the page should see the button held on
  every move (`buttons` 1) and moves about one animation frame apart. Check the ring,
  **Mouse button down** and its screen-reader announcement, that a second finger
  during a press neither lets go nor moves anything, that a cancelled touch
  (`touchcancel`) lets go, and that a two-finger touch clicks nothing. Pinch with two
  fingers (also one beside a letterboxed picture): the picture must zoom (at most four
  times) and pan with nothing reaching the page, the point between the fingers must
  stay between them, and at a zoom a tap, touch and hold and pointer mode must land
  under the finger with the ring and arrow on their points; the zoom button must show
  the level and reset it, and the end of the takeover and a pop-up taking the view
  must too. Turn pointer mode on: a CSS `:hover` menu must open and stay open after
  the finger lifts, the arrow must stay where the pointer is, a tap must click a menu
  item, a long still touch must not click and a swipe must not scroll; turning it off
  must bring scrolling back, and the next takeover must start with it off. Taps,
  double taps and one-finger scrolling must behave as before, a desktop viewer's mouse
  drag, wheel and keyboard must be unchanged, and the agent must still be refused on
  the tab.
- **Fit (takeover on a touch screen):** with a runtime that advertises
  `live-fit.v1`, take control of a responsive synthetic page from the phone-emulated
  Watch page and from the MCP App (inline and full screen): with Fit on (the default
  on a small screen) the page must lay itself out at the picture's size (the page's
  own `innerWidth`/`innerHeight` and media queries) and the picture must fill the
  viewer; turning Fit off, rotating and Fit on again must change the size and reset
  the zoom, and the choice must be remembered on the device. Give the agent a viewport
  with `browser_set_viewport` first. Then end the takeover every way: give back, an
  accepted and a timed-out request for the tab back, a request with no viewer open,
  Stop, a local pause, closing the tab, a runtime reconnect and a CLI restart, and a
  pop-up that joined it (it must be laid out at the Fit size too, and get its own size
  back). After each, the agent's next observation must show the tab at the agent's
  viewport (or the window's size without one), and closing the only Fit viewer must
  give the size back after about 10 seconds while the user keeps control. A desktop
  viewer of the same takeover must show the fitted tab; with two phones the latest one
  to ask must set the size. An older runtime must offer no Fit button.
- **Passkey prompts and browser controls:** on a synthetic loopback page that calls
  `navigator.credentials.get`/`create` with `publicKey`, have the agent click its
  passkey button: the result must carry `passkeyPrompt`, further clicks and typing
  on the tab must be refused with `passkey_prompt_open` (and the page must not
  receive them), observations must show `pageState.passkeyPrompt`, `browser_events`
  must list the `passkey` dialog, `browser_handle_dialog` must refuse `accept` and
  cancel on `dismiss` (and refuse with `dialog_blocking` while a JavaScript dialog
  is also open). A `create` that Chrome rejects at once (from a background tab) must
  not appear in the click's result. Hand the tab over: the viewer must show the passkey card;
  **Show in browser window** must bring the tab and Chrome's own prompt forward on
  the browser's screen (at most once a second), and **Cancel passkey prompt**, Esc and **Reload page** must
  each end it. Check back, forward and reload in the toolbar (keyboard shortcuts
  such as Ctrl+R must reach the page), and a conditional (autofill) request, which
  must not be reported. Started with `--no-passkey-detection`, the CLI must leave
  `navigator.credentials.get` native and report nothing. In an MCP Apps
  host, check the app small inline (no footer, icon toolbar), in full screen and
  back.
- **HTTP sign-ins:** on a loopback fixture with Basic and Digest realms (a realm of
  its own per scenario: Chrome answers a realm it signed in to by itself), a page
  with a same-origin, a same-site cross-origin and a cross-site iframe behind Basic,
  a page that navigates to a protected page by itself, and a synthetic page that
  shows a username and password: `browser_open_tab`, `browser_navigate` and a click
  on a link must return `http_auth_required` with `httpAuth` (origin, realm, scheme,
  frame, attempt) at once, `browser_events` must list the `http_auth` dialog, other
  actions must be refused with `dialog_blocking`, and `dismiss` must show the site's
  401 page. Capture the credentials page with `browser_capture_secrets` and sign in
  with `vaultId`, `names` and `expectedOrigin`: another origin, a name the vault
  lacks, a vault whose source tab navigated and a Basic username with a colon must
  each be refused definitely, with no request at the fixture; a wrong password must
  return `signIn: "rejected"` with attempt 2, the right one `answered` with 200, and
  Chrome must answer the realm's other pages by itself. Repeat with Digest. The
  same-origin iframe can be signed in to; the cross-origin one must be refused with
  `http_auth_frame_refused` and can be dismissed, and `browser_read_page` must answer
  at once (0.3.24 timed out after 10 s on all three). A navigation the page starts by
  itself in an agent's tab must be held, while one in a tab handed to the user, a
  proxy's challenge (Chrome behind `--proxy-server`) and a pop-up's first navigation
  keep Chrome's own handling; a local pause must hand an open sign-in to Chrome. In
  live view, hand a held tab over: the sign-in card must show the site and realm, a
  wrong password the rejection with the username kept, the right one the page, and
  Esc or Cancel the 401 page; also for an iframe's sign-in, and after Reload in the
  viewer. On a phone (or a phone-emulated viewer with touch), zoom the picture with two
  fingers first, then reload a Basic page: the card's fields must take focus and
  typing, Cancel and Sign in must stay in view after a rejected attempt, and touch
  input, the pointer-mode and the zoom-reset buttons must wait until the card closes.
  Right after a navigation to a page with many iframes, a mutating call must not be
  refused as `stale_queued_request`. Search every tool result, the server's and
  CLI's output and the database for the fixture's username and password: none may
  contain them. An older CLI must get `runtime_update_required` for `vaultId`.
- **An iframe's sign-in in a navigation's result:** on a loopback page whose
  same-origin iframe is behind Basic (its `401` comes a few milliseconds after the
  page's DOMContentLoaded), `browser_open_tab`, `browser_navigate` and
  `browser_history` (reload, and back to a copy of the page that an open WebSocket
  keeps out of the back/forward cache) must each return `http_auth_required` with
  `frame: "iframe"` ten times out of ten, also next to a slow same-origin frame. With
  the frame's `401` delayed to half the settle it must still; delayed to twice the
  settle, and for a cross-origin iframe, the result may miss it, and `browser_events`
  must then list it. Time `browser_open_tab` against `main` on a page without frames,
  one with a srcless and a script-written frame, and one whose cross-origin frame
  answers after 3 s (no slower), and one whose same-origin frame does (at most the
  settle slower). The page's own sign-in must still return `frame: "main"`.
- **Secrets and uploads on pages whose frames navigate:** on a page with synthetic
  credentials and three iframes, one of which navigates every 40 ms (as ads and
  embeds do), `browser_capture_secrets` must succeed and the vault stay listed and
  exportable until the page itself navigates; an HTTP sign-in with it must be
  answered. Capture from a same-origin and from a cross-site iframe with `frames`:
  the vault must survive the other frames' navigations, export, and end when its
  own frame navigates, is removed, or the page navigates. Attach a staged file to a
  file input on such a page, and in such an iframe: `browser_upload_files` must not
  be refused as `target_changed`, the page must read the file back after a few
  seconds, and `browser_transfer_status` must report it gone once the input's page or
  frame navigates. A handoff and the tab's close must still end vaults; a download
  must stay retrievable after the page navigates. Before the fix, every capture and attachment there failed.
- **Uploads across same-document navigations:** attach a staged file to a file
  input, then have the page call `history.pushState`, change its fragment, call
  `history.replaceState` and go back to an entry of the same document: after each,
  the page must read the staged bytes back and `browser_transfer_status` must
  report `attached`. A reload or a navigation to another page must delete the file
  (`resource_not_found`). Do the same with an input in a same-origin and in a
  cross-site iframe, for the frame's own and its page's same-document navigations;
  the file must go once the frame navigates to another page, or the page does.
  Attaching on a page that calls `pushState` every 100 ms must succeed. A vault
  must still end with `history.pushState` or a fragment change of its page. Before
  the fix, the file was deleted at the first same-document
  navigation of its frame, and attaching on such a page failed.
- **Tab IDs in data results:** capture a vault, list it with `browser_list_secrets`,
  export it, stage and attach an upload, and retrieve a Chrome download (checking
  `browser_transfer_status` for each): every `tabId` must be the tab's public ID as
  `browser_open_tab` and `browser_list_tabs` report it, and `browser_read_page` with
  the listed vault's `tabId` must work. Compare every result with the runtime tab IDs
  the server recorded (`browser_tabs.runtime_tab_id`): none may contain one. Repeat
  with the previous release's CLI against this server, and with this CLI against the
  previous server.
- **Actions held by a dialog wait for its answer:** open a Basic page with
  `browser_open_tab` (and with `browser_navigate`, `browser_history` back to it and
  a reload of its 401 page), wait 25 and 60 seconds, then sign in with vault
  values: `browser_events` must list no `unknown` outcome for the action before the
  answer and a `completed` one after it, and `originalActionJson` must carry the
  completed action. The same when the user signs in from the takeover card a minute
  later, and for a `beforeunload` dialog and an alert while a page loads, accepted
  25 seconds later. Answers within a second behave as before. A sign-in nobody
  answers ends the action after about ten minutes as `unknown` with code
  `dialog_unanswered` while the sign-in stays open, and answering it then still
  loads the page. Before the fix, every such action ended as
  `unknown` (`executor_uncertain`) after 20 seconds.
- **Clicks whose navigation a dialog holds:** click a link into a Basic page, with
  and without `expectNavigation` (`timeoutMs` 10,000), press Enter on it with
  `browser_keyboard` and `expectNavigation`, and click it as a `browser_batch` step;
  answer the sign-in 25 seconds later. Also click a link away from a page whose
  `beforeunload` dialog opens, and accept it 25 seconds later. Each action must stay
  pending until the answer, with no `action` event before it, and
  `originalActionJson` must carry the completed action (with `expectNavigation`,
  `navigation.matched: true`). Answers within a second behave as before. Without a
  dialog, a click that starts no navigation must still end with
  `navigation_timeout` after `timeoutMs`, and a link to a page that answers after 30
  seconds is made, as in the next scenario. A sign-in nobody answers ends the click
  after about ten minutes as `unknown` with code `dialog_unanswered`. Before the fix, such a click ended as `unknown` (`executor_uncertain`) after about 7
  seconds, and the key press with `navigation_timeout` after `timeoutMs`.
- **Clicks whose page is slow to load:** on a loopback page with links to pages that
  answer after 30, 20 and 8 seconds, click the 30-second link without and with
  `expectNavigation` (`timeoutMs` 10,000 and 3,000), double-click it, click it with
  `observe`, click a link in a same-origin iframe that opens it in the tab
  (`target=_top`), and click the 20-second link as the first step of a
  `browser_batch` whose second step waits for the new page's text. Without
  `expectNavigation` each click must complete after about five seconds with
  `navigationLoading: true` and its note, with `observe` at once with
  `observation.available: false` and `navigationLoading: true`, and
  `browser_wait_for` must then see the page arrive. With `expectNavigation` the
  click completes with `navigation_timeout` after `timeoutMs` (or the click's five
  seconds when longer), without the note, and the 8-second link with
  `navigation.matched: true`. `browser_form_input` `checked` on a checkbox, in the
  page and in an iframe, whose change opens the 30-second page completes the same
  way. Unchanged: a plain link, a button that starts no navigation, a link that
  loads a slow page only in its iframe, and a covered and a disabled button
  (`target_not_actionable` with `covered` and `disabled`). Click a link into a Basic
  realm whose page answers 30 seconds after the sign-in, and sign in five seconds
  later: the click completes with `navigationLoading: true`, and the answer's
  `originalActionJson` carries it although the click ended while the answer waited
  for the site. Before the fix, each such click failed as
  `target_not_actionable` after about 7 seconds, although the page then loaded, and
  that `originalActionJson` was `null`.
- **A click whose handler keeps the page busy:** on a loopback page, click a button
  whose click handler runs a synchronous loop for 8 seconds, and set a checkbox with
  `browser_form_input` whose change handler does the same. Each must end after about
  five seconds as `unknown` with `page_busy` and a recovery that says to wait and
  read before repeating, and the page must then show that the handler ran. Unchanged:
  a button whose handler runs 3 seconds completes; a button under an overlay, a
  disabled one, and one whose mouseover shows a cover over it (Playwright's check
  stops the click's input) end as `target_not_actionable` with `covered` or
  `disabled`. Before the fix, the busy click and checkbox failed as
  `target_not_actionable` ("It probably did not happen") after about 7 seconds.
- **Reads while a tab loads another page:** click a link to a page that answers
  after 30 seconds, then at once call `browser_read_page`, `browser_inspect`,
  `browser_screenshot`, `browser_run_js`, `browser_export_page`,
  `browser_capture_secrets` and a click by ref: each must be refused within a second
  with `navigation_loading` (`retrySafe: true`, `pendingNavigation` with the redacted
  URL), and work again once `browser_wait_for` saw the page arrive. `browser_wait_for`
  with a short `timeoutMs` ends with `wait_timeout`, and `browser_events` answers. The
  same after a form submission, a redirect to the slow page, a script that sets
  `location.href`, and a `browser_navigate` that ran out of its 20 seconds. A click
  with `observe`, and Enter with `expectNavigation` (`timeoutMs` 3,000) and `observe`,
  return without waiting for the outline (`available: false`, `navigationLoading:
  true`); a batch `[click the 20-second link, read_page]` stops at the read with
  `not_dispatched`. Nothing is refused after a link to a page that commits at once
  and loads slowly, a slow link inside an iframe, a 204 answer or a download, nor
  while an HTTP sign-in is open (`dialog_blocking`, as before). Before the fix, `browser_read_page` failed after 12 seconds with `execution_timeout`, and
  the other reads waited about 25 seconds for the new page and then failed or
  answered for it.

## Record evidence and stop

Record date, operator, Git commit, server/CLI/Chrome/agent versions, edition,
platform, scenario, actual actions, observed outcome, screenshots or artifact
hashes, and limitations. Keep provider/model details in a private operator record.
Redact upstream URLs, header names/values, routing IDs, credentials and transfer
URLs from any shared report. A useful result is `observed`, `failed`, `blocked` or `not checked`,
not a fabricated suite-wide pass count.

Exit OpenCode. Stop the exact CLI/profile and any local server/database you
created, revoke the session MCP token, and confirm owned processes stopped.
Preserve personal profiles, unrelated services and recovery data. The launcher
prints the exact retained session directory and writes `ownership.json`; remove
only that directory after reviewing needed evidence and ensuring no child uses
it. It intentionally does not delete transcripts or browser data automatically.
