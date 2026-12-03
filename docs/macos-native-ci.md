# macOS native Chrome CI

The native package job installs **official Google Chrome stable** from Google's
universal macOS DMG into a unique directory under `RUNNER_TEMP`. It does not use
`/Applications`, change a user's installation, or fall back to a runner's baked-in
browser. The installer verifies the copied bundle's signature, Google signing
team, and bundle identifier, and logs the downloaded SHA-256 and browser version.
Linux's existing setup-chrome installation is unchanged.

## Why not Chrome for Testing on macOS?

On 2026-10-19, with macOS 15.6.1 arm64, Node 24.16.0, Bun 1.4.0, and
playwright-core 1.63.0:

- **CfT 155.0.8059.84** (official mac-arm64 ZIP) announced its nonzero loopback CDP
  endpoint. HTTP `/json/version`, WebSocket attachment, and initial JavaScript
  evaluation worked; `navigator.webdriver` was natively `false`. The first
  localhost HTTP navigation stalled before the fixture received a request.
- A separate Node HTTP/WebSocket probe using raw CDP, **without Playwright**,
  reproduced the stall at `Page.navigate`. Chrome's network-service process was
  alive; sampling found its main thread waiting in `mach_msg`. Shutdown eventually
  reported a teardown watchdog expiry. Fresh extraction of the ZIP with `ditto`
  reproduced the failure. This used real `HOME`, `TMPDIR=/tmp`, and new isolated
  profiles, not the earlier long temporary paths or invented home.
- **Official Google Chrome 155.0.8059.85** from the stable universal DMG passed the
  same raw probe, the headed lifecycle's first/restarted/ephemeral downloads, and
  all **47 native package tests** (421 assertions) against a clean packed Node CLI
  install. This includes existing headless runtime tests, signals/live-view
  restart, and simultaneous real-Chrome profiles.

This isolates the observed failure to the macOS CfT distribution/build, rather
than the production owned-process launcher or Playwright transport. It does **not**
identify the upstream code defect, nor distinguish the distribution from the
`.84`/`.85` patch difference. No sandbox workaround or WebDriver spoof is justified.
The earlier runner Chrome 152 also failed the restarted-profile download test;
using that old image is not an acceptable fallback.

## Verification contract

Keep `TMPDIR=/tmp` for short macOS Unix socket paths and keep the actual `HOME`
for Chrome. Tests isolate the CLI installation and dedicated browser profiles.
The workflow runs the same nine native test files on Linux and macOS, including
`native-lifecycle.test.ts`'s restarted-profile download regression. Do not skip
that test or weaken the headed launch contract to accommodate a browser build:
no `--enable-automation`, headless mode, debugging pipe/port zero, WebDriver
spoof, disabled web security, or disabled sandbox in the production launcher.

The DMG follows stable updates rather than freezing an old browser. Before
switching back to CfT, verify raw CDP navigation and the complete native suite on
the proposed version. Local macOS validation is not a replacement for rerunning
the GitHub macOS runner job after this change is integrated.
