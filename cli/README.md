# @ricsam/browser-mcp

Native Chrome companion. Requires Node >=22.14.0 and an installed
Google Chrome. No browser download or startup occurs during npm installation.

Release 0.3.33 uses one cross-platform Node package with matching server/chart 0.3.33, native protocol 3 and the database schema of 0.3.32. It adds the runtime side of `browser_profile` (CPU profiles, Chrome Performance traces and sampled heap profiles of one tab, each kept as a download of the agent session) and of `browser_performance_metrics` (Chrome's counters for a tab), and gives `browser_diagnostics` the place an error was thrown and its stack. 0.3.32 added the runtime side of read-only MCP tokens (capability `read-only-scopes.v1`): for such a token the runtime reads a tab without taking it from the agent session that uses it, and refuses anything but listing tabs and reading pages; the 0.3.32 server also changed its database schema. 0.3.31 was the first release from the public repository https://github.com/ricsam/browser-mcp, under the MIT License and with npm provenance; its code is that of 0.3.30, a security update of the server runtime, Bun 1.4.5 (0.3.29 keyed managed sign-in limits on the client address Cloudflare reports, 0.3.28 moved the server to Better Auth 1.7.27); the CLI is built with Bun 1.4.5 and behaves as 0.3.26; the CLI runs on Node as before and its behaviour is that of 0.3.26. The runtime keeps an action whose navigation an HTTP sign-in or a JavaScript dialog holds pending until the dialog is answered (at most about ten minutes, then `dialog_unanswered`), completes a click on a link to a slow page with `navigationLoading`, refuses reads of a tab that is loading another page at once with `navigation_loading`, reports a click that a busy page had not finished handling as `page_busy`, and lands clicks, hovers, drags and element screenshots on elements of cross-site iframes with borders or padding and of frames that a back/forward-cache restore moved. It retains 0.3.25's HTTP Basic and Digest sign-ins as dialogs (dismiss them, sign in with local vault values, or let the user sign in from live view) and Fit for phone viewers, and 0.3.24's `target` locators on actions, DOM-backed refs and structured search matches, compact outlines with an interactive view, waits for text, network quiet and time, read-only scripts, WebMCP calls by name, element screenshots delivered as images or files, isolated browser sessions, typing into code editors, reopening the previous tabs at start (`--no-restore-tabs` to start blank), and back/forward-cache, crashed-tab and background-tab handling. Each new argument needs its capability; older servers do not offer it and older runtimes are refused with `runtime_update_required`. Passkey prompt detection and back, forward and reload for the user who controls a tab with `--live-view` (0.3.22), takeover from the dashboard or an MCP App with `user_in_control` refusals (0.3.21), `pageState` timing (0.3.20), upload and secret-export capabilities in tool text with up-front transfer grant limits (0.3.19), private download routing (0.3.18), background screenshots and capture-only download retry remain. Verified readiness is still required before retrieving bytes. Keep administrative sign-ins outside automated profiles unless deliberately delegated: internal pages, local files and the Browser MCP dashboard are no longer blanket-blocked, subject to Chrome's interface limits. Stop the old CLI before upgrading, then restart the same named profile to preserve sign-ins and pairing; never replay uncertain actions automatically.

```sh
npm install -g @ricsam/browser-mcp@0.3.33
browser-mcp browser start --server https://browser-mcp.click --profile work
browser-mcp browser status --profile work
browser-mcp browser pause --profile work
browser-mcp browser resume --profile work
browser-mcp browser stop --profile work
```

Approve the printed pairing link in your ordinary browser. Credentials are stored
in restrictive files under `~/.browser-mcp`; never pass them in command arguments.
Profiles are dedicated and persistent by default. `--ephemeral` is explicit.
`--chrome-path /absolute/path/to/chrome` selects an installed binary, never a
profile. Profile names cannot contain paths. Your daily-driver profile is never
opened, copied or attached. `--live-view` enables screenshot-based live view
locally (off by default); remote viewers cannot enable it. With it, the signed-in
owner can also take control of the streamed tab (takeover) from the dashboard or
an MCP App; the agent cannot use that tab until control returns.
`--screenshot-max-edge 1568` scales screenshots down so their longer side is at
most that many pixels (512 to 2000, default 2000), for MCP clients or models that
would otherwise shrink larger images and so misplace coordinate clicks. It does
not apply to screenshots delivered as files (`browser_screenshot` with `deliver`
`file` or `both`), which keep their full resolution: Chrome's device pixels, up
to 8,192 on the longer side. Element screenshots (`ref` or `selector`) scroll the
element into view and capture its box, like Playwright's `locator.screenshot()`.

Foreground lifecycle: keep the CLI running. Ctrl-C, stop, or normal CLI exit
closes its Chrome. There is no detach or automatic CDP reattachment. Each launch
has a fresh instance identity. Relay reconnect does not replay admitted actions.
Signals received during launch cancel further startup and wait for the bounded
Chrome launch (up to 30 seconds) before closing acquired resources. Repeated
signals wait for that same cleanup. Pairing waits are cancelled too. A cleanup
error is reported after the other safe cleanup stages have been attempted.

A named profile reopens the web pages (`http`, `https` and `file`, from the first
100 tabs opened, never Incognito) that were open when it last stopped, whether by
Ctrl-C, stop, closing the last window or a crash. They reopen as user tabs with
new tab IDs, once the runtime's page protections are in place, and load again as
if typed into the address bar, with all of the site's cookies: history and form
contents are not restored, and an agent's temporary tabs come back as ordinary
tabs. `--no-restore-tabs` starts with a blank window instead. The addresses are
kept owner-only in the profile directory (`open-tabs.json`); ephemeral profiles
save nothing. Keep Chrome's own "On startup" setting at "Open the New Tab page"
in the dedicated profile, and do not pin tabs there.

Agents can create isolated browser sessions in a browser (`browser_create_session`)
to be signed in to the same site as several accounts at once. Each is a Chrome of
its own with its own profile under `~/.browser-mcp/sessions/<profile>/`, started in
the background (its first tab in a minimized window) when a tab is opened in it,
stopped after 10 minutes without tabs and with the CLI, and kept on disk, still
signed in, until an agent ends it, which deletes its profile. `status` lists them;
`recover` also removes their verified stale locks. An ephemeral browser's sessions
are deleted when it stops.

Agents click and type the way a person does. A ref that the page draws over or
hides while it still takes input, such as a code editor's text input (Monaco,
CodeMirror 5, Ace) or a styled checkbox's native input, is clicked with trusted
mouse input where its widget or label is drawn, and typing then goes to the
editor, which applies its own typing rules. A stale ref, a covered or hidden
target, or a code editor given to `browser_form_input` is answered with what to do
instead rather than a timeout.

Actions also take a `target` locator such as `{"role":"button","name":"Save"}`,
resolved to exactly one visible element when the action runs; none or several
are refused before any input, with candidates. Every visible `browser_read_page`
query match has a ref, also one the outline leaves out, such as a text span in a
table cell: a DOM-backed ref (`d12`, `f1d3`) that every ref-taking tool accepts.

Every Chrome launch enables WebMCP by default, equivalent to setting
`chrome://flags/#enable-webmcp-testing` to **Enabled**. The launcher passes
`--enable-features=WebMCP,WebMCPTesting,DevToolsWebMCPSupport` to support current
and earlier Chrome feature names, including the older DevTools protocol gate.
This applies to persistent, ephemeral and multi-profile browsers. Restart the
CLI/browser after updating to pick it up; no manual flag or profile edit is
needed. WebMCP still requires a supporting Chrome version and a site that
registers tools; it does not automatically invoke tools or grant permissions.

Chrome runs headed, without `--enable-automation`, `--headless`,
`--remote-debugging-pipe` or `--remote-debugging-port=0`, so its native
`navigator.webdriver` stays false (no getter override or stealth script).
Control uses a fresh nonzero loopback CDP port for each launch. The CLI connects
only to the endpoint announced by its own Chrome child, never a pre-existing
browser. This local listener is unauthenticated: other local processes can
control the profile outside MCP authorization and pause controls. Do not expose
or forward it; use a trusted host, not an untrusted multi-user machine.

Crash locks are deliberately not removed automatically: verify the exact prior
owner and Chrome processes are stopped before operator recovery. Retained recovery
artifacts and OS/Chrome crash files are not automatically scavenged (the safe JSON
incidents below have their own bounded retention). Never remove directories by name prefix.

### Multiple browsers

Use a different profile for each browser. Repeat `--profile` to launch two or
more isolated Chrome instances in one foreground command (CLI 0.3.7 or newer):

```sh
browser-mcp browser start --server https://browser-mcp.click --profile work --profile personal --profile testing
# From another terminal, control only the chosen browser:
browser-mcp browser pause --profile work
browser-mcp browser status --profile personal
browser-mcp browser stop --profile work
```

Each profile has separate sign-ins, pairing credentials, local controls and a
browser registration in the dashboard. Approve each new profile's labeled link,
then configure its own MCP URL/token. Closing or stopping one browser leaves the
others running. Ctrl-C closes all browsers started by that command, and the CLI
exits after the last browser stops. A launch/runtime failure stops the group and
waits for cleanup; it never takes over an existing profile.

`--server`, `--chrome-path`, `--ephemeral`, `--live-view`, `--no-restore-tabs` and
`--screenshot-max-edge` apply to all profiles in that invocation. With
`--ephemeral`, each profile name still identifies its pairing and local
controls, but its Chrome data is throw-away. Omitting `--profile` selects
`default`; duplicate profile names are rejected.

Alternatively, run separate `browser start` commands with different profiles in
separate terminals (also supported in 0.3.6). This lets you choose different
options and independent CLI lifetimes. Never launch two owners of the same
profile; use `--profile personal` rather than deleting a busy profile's lock.
Local control and recovery commands accept one profile at a time.

### Chrome exit diagnostics and privacy

Unexpected Chrome exits and startup failures produce a concise terminal summary
and a nonzero CLI result. A requested normal shutdown is not reported as a crash.
A CDP disconnect is recorded separately: a lost connection alone is **not proof
that Chrome crashed**. Exit codes/signals and shutdown intent distinguish these
cases; a classifier label is a hint, not a diagnosis.

Safe incident JSON is retained in `~/.browser-mcp/diagnostics/`, outside disposable
profiles and run directories, so it survives ephemeral cleanup and CLI restarts.
Records include timestamps, logical profile/instance identity, PID, CLI/Chrome
versions, lifecycle stage/reason, exit code/signal, shutdown/disconnect flags and
the diagnostic file location. Lifecycle reasons are fixed CLI descriptions, not
exception messages. `exitDuringCleanup` distinguishes cleanup-generated signals
from an independently observed Chrome exit. A disconnect gets a two-second grace
period for the child exit event before cleanup starts; if Chrome is still alive,
the result remains a disconnect, not a claimed crash. Treat identity/path metadata
as local private information.
Directories require owner-only 0700 permissions and records are exclusively
created with 0600 permissions; symlink paths and hardlinked records are refused
or left untouched, never followed or scavenged.

Chrome stderr is streamed into a bounded classifier, **not a raw log**. Only fixed
labels (display, sandbox, profile-lock, disk, crashpad, fatal-check, process-crash),
severity counts, suppression/overflow counters and the last 32 classified events
are retained. Unknown lines are counted but discarded. Lines over 4,096 characters
are discarded in full, including their prefix and suffix. No stderr text,
filenames, URLs, CDP endpoints, page text or exception strings are retained in
these diagnostics. There is no raw logging mode, crash-file collection or upload.

Each incident is limited to 32 KiB. On a successful write, retention keeps at most
20 recognized safe records and removes recognized records older than 30 days
(the newly written record is always kept). Rotation runs on writes, not on a timer.
Unknown, malformed, non-private, symlinked or hardlinked entries are left alone
and do not count toward this limit. Concurrent writers serialize through a private
`.retention-lock` directory; an uncertain/stale lock is never automatically
removed, and a busy/unsafe store produces a fixed storage-failure summary rather
than printing underlying errors. After a host crash, an operator must establish
that no writer is active before removing that exact empty lock directory.

For deeper investigation, macOS may retain system `.ips` reports in
`~/Library/Logs/DiagnosticReports` (also check `/Library/Logs/DiagnosticReports`).
Chrome's `chrome://crashes` page may list recorded crashes when reporting is enabled.
Crashpad paths vary by version/configuration: check the dedicated user-data
folder's `Crashpad` or `Crash Reports` directory; macOS builds may instead use
`~/Library/Application Support/Google/Chrome/Crashpad`, and Linux builds may use
`~/.config/google-chrome/Crash Reports`. Linux OS crash reports, when enabled, may
also be available through `coredumpctl list` or `/var/crash`. None is guaranteed.
Inspect these locally only if needed; raw dumps may contain credentials or page
content. The CLI does not read, collect or upload them. OS/Chrome reports can
survive restart under their own retention policies; reports inside an ephemeral
profile are removed with that profile. Retention here applies only to this CLI's
safe JSON, not OS/Chrome reports or retained recovery artifacts described below.
If the CLI itself is killed abruptly (for example SIGKILL), it cannot guarantee
an incident record; consult platform reports and the recovery instructions.

### Explicit crash recovery

After stopping the prior host and its dedicated Chrome, run:

```sh
browser-mcp browser recover --profile work
```

Recovery supports Linux/macOS and the 0.3.5 lock format. It removes only the
verified stale control socket and then `runtime.lock`; profile, downloads and run
data are retained. It never removes Chromium `SingletonLock` artifacts. Recovery
requires a definitely absent owner PID (PID reuse and permission errors refuse),
a successful process scan with no possible profile process, and an absent socket
or a socket that explicitly refuses connections. A live listener, uncertain scan,
foreign host singleton, unsafe permissions/symlinks or changed artifact refuses
recovery with exact paths. A socket without lock provenance is never deleted.

Root, profiles and profile directories must belong to you and have mode 0700;
lock/socket artifacts must be private and owned by you. Run only one recovery,
with no concurrent startup, shutdown or manual artifact changes. The existing
runtime lock remains until socket cleanup finishes; no extra crash guard is created.
A crash can retain a small `c-*` private socket-binding directory containing its
`ownership.json`. These do not block restart and are not scavenged by recovery;
never delete them by prefix.

For a socket without lock provenance, recovery deliberately refuses. Do not create
a replacement lock. First stop all hosts that could use this profile, prevent new
starts, and inspect the exact socket/profile paths from the error:

```sh
ps -axww -o pid=,command=  # inspect for the exact profile and surviving Chrome
ls -ld /exact/root /exact/root/profiles /exact/profile
ls -l /exact/control-HASH.sock
lsof -n -U               # inspect for the exact socket and any open owner
```

No output from `lsof` alone proves nothing if permissions or process visibility are
limited. A qualified operator must establish provenance separately, verify each
ancestor is not a symlink, current-user ownership/private permissions, no profile
process or listener, and an unchanged socket inode. Only then may that operator
manually unlink that exact socket (never profile directories or Chromium singleton
files). Otherwise retain it and investigate. Socket names hash the logical profile
name (`work`), not its absolute directory, preserving 0.3.5 compatibility.

Browser hosting supports Linux and macOS. Linux requires a graphical display
and working Chrome sandbox (unprivileged user namespaces or a vendor-supported
sandbox). Windows browser hosting and secure file/secret output are not supported.
Agent-only helpers do not require Chrome or a display:

```sh
browser-mcp files --help
browser-mcp secrets --help
browser-mcp forward --help
```

Native file/secret capabilities use separate bounded HTTPS streams. Secret
exports require explicit safe output paths; they are never printed to stdout.
Do not source page-derived dotenv as shell code. Capability files are sensitive.

To drive a browser's MCP tools from a shell or a coding agent, use the separate
command-line client, `@ricsam/browser-mcp-client` (`browser-mcp-client`), which
has no dependencies and needs no Chrome.

Password inputs are masked at observation source, including nested frames.
Screenshots/live view, arbitrary JS,
ordinary page text and hostile scripts are **not** universally redacted. Clipboard
requires explicit authority and browser permissions; permissions are not silently
granted. The unrestricted document-target policy removes URL/origin exclusions,
including control-plane pages, internal viewers, nested frames and inherited
origins; Chrome may still refuse individual operations. Unprobed capability
fields are not proof of support. Viewer DOM/pixels do not establish complete PDF
text or original bytes: use the site's/viewer's actual download and the existing
scoped transfer tools when original files are needed.

Keep dashboard and other administrative sign-ins in a separate non-automated
profile unless intentionally delegating that authority. A browser controller can
exercise signed-in UI and same-origin requests even with HttpOnly cookies.
Authentication, session/tab claims, local pause and transfer/revocation controls
remain; shared-profile tab claims are not a hostile-client sandbox. The runtime
is not a remote shell, public CDP endpoint or arbitrary host-filesystem server,
but Chrome-permitted `file:` documents can expose files readable by its OS user.

License: see LICENSE. Public dependency notices: THIRD_PARTY_NOTICES.md.
