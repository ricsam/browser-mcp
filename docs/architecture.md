# Native architecture contract

The native CLI (`@ricsam/browser-mcp`, Node >=22.14, pinned Playwright 1.63.0) owns dedicated Chrome profiles. The Bun control plane retains managed/community build-time authentication differences and PostgreSQL metadata. Native protocol 3 negotiates version, operations and real capabilities; unsupported work fails closed.

```text
MCP client or command-line client → authenticated control plane → outbound native runtime → private Chrome
agent HTTPS capability → bounded data relay → private staging / completed download / secret vault
agent connector → scoped forwarding relay → browser loopback listener
viewer → ticketed live relay ← separate opt-in native media connection
viewer takeover request/input → live relay → runtime control connection (live-control.v1)
```

Exactly one server process/replica owns routing and leases. Persistent operation outcomes avoid replay of uncertain mutations; reconnect is not stream resumption. Opaque runtime tab IDs are fenced by instance/document generation and mapped to public IDs. Credential-bound sessions are not authorization derived solely from a client-supplied string.

Isolated browser sessions (`browser-sessions.v1`) are runtime state: the CLI runs one owned Chrome per named browser session, each with its own profile, lock, download guard and private spool, and keeps their registry under `~/.browser-mcp/sessions/<profile>/`; the server stores nothing about them. One runtime instance follows every session's Chrome, so its tab IDs stay unique and imply their session, and ownership, queueing, takeover and transfers apply unchanged. The server refuses `open_tab` with `session` to a runtime without the capability, which would open the tab in the default session. See [tools](mcp-tools.mdx#browser-sessions) and [native CLI](native-cli.mdx#isolated-browser-sessions).

## Dashboard API

`Browser = {id,name,createdAt,lastSeenAt,connected,installation: {version,protocol,capabilities,updateRequired}|null}`. Broker runtime metadata uses `runtimeInfo`, not an alternate runtime adapter. The dashboard shows advertised capabilities and version; connection state alone is not proof a command is supported.

Device authorization remains `POST /api/device/start`, `GET /api/device/:code`, `POST /api/device/:code/approve`, `POST /api/device/poll`. Proof-bound one-time redemption is separate from signed-in approval. Command-line sign-in mirrors it for MCP tokens: `POST /api/pairing/start` and `POST /api/pairing/poll` take JSON and proof, never cookies; the owner's `POST /api/pairing/review` (by user code) and `POST /api/pairing/decision` need the dashboard session and the same origin, and find only requests for the reviewer's own browsers. Requests live in `mcp_pairings` (challenge hash, user code, scope, token expiry, state); the token is minted at the first poll after approval, once, and only its hash is stored. MCP tokens carry a scope (`browser_tokens.scope`): read tokens (`mcpr_`) list and call only `READ_SCOPE_TOOLS` (`shared/browser-tools.ts`), enforced in `backend/mcp.ts` before admission, and take no tab locks. Their runtime commands carry `scope.readOnly` for runtimes that advertise `read-only-scopes.v1`, which then read a tab without claiming it and refuse other operations; older runtimes reject that flag, so the server serves read tokens only tab listings and runtime health there. Managed uses GitHub; community supports protected first-admin bootstrap and configured OIDC. Browser credentials and MCP tokens remain distinct.

MCP uses `/b/:id/mcp`. Runtime control uses `/ws/browser`; live media and ticketed viewers retain separate connections. See [data contracts](native-data.md) and [forwarding decision](forwarding-decision.md) for exact capability paths, framing and limits.

## Safety invariants

- No public raw CDP, remote shell, arbitrary filesystem transfer API or daily-driver profile import. Chrome-permitted `file:` documents can expose files readable by its OS account.
- Document targets, including control-plane/internal pages, inherited origins and nested frames, have no product URL/origin denylist. Chrome/CDP limitations remain; authentication, scope and tab ownership are separate. See [document access](document-access.md).
- Password observations fail closed if masking is unavailable. Screenshots, plain text and arbitrary JS are not universal sensitive-data filters.
- Bulk bytes stay out of control messages and PostgreSQL. Secret capture values stay out of ordinary results, receipts, artifacts and logs.
- Scoped capabilities are themselves secrets; TLS does not imply operator-blind encryption.
- Local pause cannot be remotely reversed. Revocation/disconnect invalidates dependent work; never replay uncertain effects.
- Takeover is coordination, not a security boundary: while the user controls a tab, the relay refuses agent calls on it before admission and the runtime refuses queued or new operations on it before dispatch, without replay. User input is validated twice (relay and runtime), relayed only for the controlled tab, and never logged.
- Cleanup requires exact owned resource identity, not filename prefixes or missing process guesses.

## Build and distribution

`bun scripts/build-cli.ts` builds `cli/dist`; `cli/package.json` is the publishable package. `bun scripts/build-client.ts` builds the command-line client into `client/dist/main.js`, one module with the tool catalog bundled and no runtime dependencies; `client/package.json` is its publishable package, `@ricsam/browser-mcp-client`. The client is an MCP client of `/b/:id/mcp` like any other (protocol revision 2026-07-28 with a fallback to 2025-era requests), with no other access to the server or the runtime. `scripts/build.ts` creates edition-specific server/dashboard bundles. `cli/` and `client/` install their dependencies with Bun from lockfiles of their own (`cli/bun.lock`, `client/bun.lock`); the npm CLI packs and publishes them. npm package publication is separately gated by `.github/workflows/publish-cli.yml` (and `.github/workflows/publish-client.yml` for the client), protected `npm-release` environment (version tags only), the exact release tag pinned in that workflow, reviewed pack contents and clean installation tests. Published from this public repository through npm OIDC trusted publishing, each version carries npm's provenance attestation.

Releases are unified: the server image, the CLI package, the client package and the Helm chart share one version. The server reports the root `package.json` version as its MCP `serverInfo.version` (`backend/version.ts`), and the CLI its own `package.json` version for `--version`, `browser status` and the runtime version it sends the server (`cli/src/version.ts`), and the client its own for `--version` and the `clientInfo` it sends (`client/src/version.ts`). The builds inline only that string, and nothing else declares it. The release workflow's `prepare` job runs `bun scripts/check-release-versions.ts <tag version>`, which fails unless the package files, the server, CLI and client versions and the chart's `version` and `appVersion` all equal the tag's version; run it locally after a version bump. The CLI and client publication workflows also check that the built package reports its version.

The native release is a clean replacement with narrowly scoped application-state reset, not compatibility with old test registrations.
