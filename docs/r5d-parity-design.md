# Browser control contract

The native implementation reuses browser semantics, not a private r5d runtime dependency. Its package must install independently using Node, with pinned Playwright 1.63.0 and no private/unpublished runtime dependencies.

Semantic refs, frame-aware reads, trusted input, screenshots and coordinate mapping, waits, observations, dialogs, downloads, diagnostics, explicit JavaScript, clipboard and WebMCP retain their user-authorization boundaries. Advertise only operations implemented by the connected runtime; capability availability is not authorization. Unsupported platform/browser features fail explicitly.

Native protocol 3 uses opaque runtime tab IDs fenced by browser instance and document generation. Ref/chooser/handle validity must be rechecked after navigation and reconnect. A successful input dispatch does not prove the requested website result. Admission, idempotency and persisted honest outcomes prevent uncertain mutations from being automatically repeated.

Agent sessions are credential-bound. Separate agents' tab locks reduce accidental interference but are not a sandbox against a malicious client holding broad browser credentials. Lifecycle cleanup is ownership-aware and must not delete personal tabs/profiles/files.

See [architecture](architecture.md), [tools](mcp-tools.mdx), [native data](native-data.md), [forwarding](forwarding-decision.md) and [security](security.mdx). Exact tests and unsupported capabilities belong in release evidence; source reuse alone is not evidence of parity.
