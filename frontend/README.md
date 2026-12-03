# Browser MCP dashboard

React + TypeScript on the official Vite scaffold. Uses plain `fetch`, same-origin session cookies, and the exact API shapes in `../docs/architecture.md`. No routing or authentication client dependency.

## Development

```sh
cd frontend
bun install --frozen-lockfile
bun run dev --host 127.0.0.1
bun run typecheck
bun run lint
bun run build
```

Vite proxies `/api`, `/b/`, and WebSocket `/ws` to `localhost:3000` without rewriting Host or Origin. Start the backend with `PUBLIC_URL=http://127.0.0.1:5173` and open that exact Vite URL for the command above. If using `localhost` instead, use `PUBLIC_URL=http://localhost:5173` and open `http://localhost:5173`; do not mix the two hosts. The backend validates Host and Origin, so leaving `PUBLIC_URL` at port 3000 will reject proxied requests. Configure identity-provider callbacks against the same Vite origin. Sign-in return callbacks use the current page origin. Production output is `dist/web` at the repository root. The backend must serve the SPA fallback for `/connect` and `/settings`.

Fonts are self-hosted, with SIL Open Font Licenses in `public/fonts`; the UI makes no third-party font or analytics requests.

## Routes and API assumptions

- `/`: browser inventory, MCP tokens, connection management, recent audit metadata.
- `/settings`: community administrator OIDC settings, hidden and guarded for other users.
- `/connect?code=<uuid>`: authenticated device metadata, expiration, and explicit consent. Email sign-in stays on this route. GitHub / generic OIDC sign-in includes its absolute URL as `callbackURL` and `errorCallbackURL`.
- `/api/config` selects the edition and available sign-in methods. `/api/me` is the session authority; a 401 means signed out. Other protected API 401s clear the dashboard and any once-only credentials.
- Better Auth POST `/api/auth/sign-in/social` receives `{provider: "github", callbackURL, errorCallbackURL}`. POST `/api/auth/sign-in/oauth2` uses `providerId: "oidc"`. Both return `{url}` to navigate to. Email endpoints accept Better Auth's standard fields. Session cookies are handled by the browser, never persisted by frontend JavaScript.
- Device approval accepts `status: "pending"`, disables approval when expired, and treats `approved` / `consumed` as completed. Cancel navigates away without calling approve; the contract has no deny endpoint.
- Browser and audit polling occurs only while visible. MCP URLs come from the token creation response, not a guessed URL. Tokens are displayed only from create / rotate responses and erased on modal dismissal, sign-out, or expired session. No saved token retrieval, localStorage, sessionStorage, or credential-bearing query parameters.
- Blank OIDC client secret is omitted on save, preserving the backend's encrypted value. Disabling OIDC does not erase configuration. Server authorization and issuer validation remain authoritative.
- The copied generic remote-MCP configuration uses `mcpServers`, `url`, and `headers.Authorization`. It requires a client supporting remote Streamable HTTP and bearer headers; it is not claimed to work in every MCP client.
- `/watch/<browserId>`: live view (sign-in required; the SPA fallback must serve it). The page POSTs `/api/browsers/:id/watch-ticket` (same-origin, `{}` body) for a fresh single-use ticket per connection, then opens the relay WebSocket from the response's `relayUrl` and sends `{type:"auth", ticket}` as the first message. No ticket or token ever appears in a URL.

## Live viewer and MCP App

`src/watch/viewer.ts` is one framework-free viewer (canvas frames via `createImageBitmap`, agent cursor overlay, states, Stop) shared by the dashboard Watch page and the MCP App. `bun run build` runs a second Vite build (`vite.mcp-app.config.ts`) that emits the MCP App as one self-contained document, `dist/web/mcp-app/live-view.html` (inline JS/CSS, no other files), served by the backend as `ui://browser-mcp/live-view`. It uses `@modelcontextprotocol/ext-apps`' `App` bridge, gets tickets from the app-only `browser_watch_ticket` tool through the host, and needs only the relay origin in `_meta.ui.csp.connectDomains`.

## Manual browser verification

Use the real backend, native Chrome runtime and an operator-driven OpenCode
session, following [manual testing](../docs/manual-testing.md). There are no
mocked API, Playwright or automated product test suites.

Manually inspect bootstrap/sign-in, explicit device approval, one-time credentials,
browser controls, token expiry/revocation, OIDC blank-secret preservation,
offline errors, responsive layouts and locally opted-in live view. Record the
actual edition, platform and outcome; a compiled frontend is not acceptance evidence.
