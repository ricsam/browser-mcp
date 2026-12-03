# Notices

Browser semantic/action, event, input and snapshot modules were adapted from the
`r5d-browser` package of Octomerge (r5d), which has the same copyright holder as
this package; they are distributed under this package's MIT License. That package
and its unpublished APIs are not runtime dependencies. The snapshot adapter is
specifically reconciled with Playwright 1.63.0 and fails closed on incompatible
Playwright-internal snapshot APIs.

Public runtime dependencies installed alongside this package:

- `playwright-core` 1.63.0 — Microsoft Corporation, Apache License 2.0.
  Its package includes LICENSE, NOTICE and ThirdPartyNotices.txt. Those notices
  apply to its bundled third-party code. No browser binary is included here.
- `ws` 8.22.0 — Einar Otto Stangvik and contributors, MIT License.
  See `ws/LICENSE` in the installed dependency.

Chrome is separately installed software governed by its vendor's terms.
