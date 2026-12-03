# Forwarding decision: first-party bounded TCP connector

Decision (2026-10-01): ship **one** production implementation: `browser-mcp forward`, the native browser plugin, and `/api/forward/v1` WSS relay. Do not distribute or auto-download wstunnel. The real binary spike below demonstrated that wstunnel can carry the traffic, but does not eliminate the browser-side authenticated outbound bridge or our lease lifecycle.

## User contract

MCP `browser_create_forward` takes `browserPort`, `targetPort`, optional `browserHost`/`targetHost` (`127.0.0.1` or `::1` only), and `ttlMs` (1 second–15 minutes, default 5 minutes). `browser_list_forwards` reports only this authenticated scope; `browser_stop_forward` ends one exact lease. Tool registration is maintained by the server's MCP module.

The create result includes a **sensitive** `capability` JSON object. Save just that object to an owner-only regular file (0600 on POSIX), then run:

```sh
browser-mcp forward --capability-file ./forward-capability.json
# alternatively pipe the JSON object through stdin:
trusted-capability-producer | browser-mcp forward --stdin
```

No token argument, query credential, browser cookie, or broad MCP credential is accepted by the stream endpoint. The helper does not launch/download Chrome. Treat the capability as a password: MCP structured results are not inherently model-private. The CLI emits no application traffic or capability contents. Windows file ACL protection is not implemented by this helper; prefer a trusted stdin channel there until platform verification.

Forwarding requires a verified HTTPS/WSS endpoint. A community control server can start on loopback HTTP, but forward creation fails with a TLS-required error; the connector never downgrades to plain WS.

The flow is Chrome → browser-host explicit loopback → browser outbound WSS → relay → agent outbound WSS → agent-host explicit loopback. No public CDP, SOCKS, arbitrary bind, Unix socket, UDP, destination DNS resolution, LAN bridge, or public target listener. The browser listener is **not** on the central server. IPv4/IPv6 loopback must be selected explicitly. An already occupied port fails, never takes over an existing listener.

`listener-ready` means both endpoint channels are attached and the browser listener exists; it does **not** establish target reachability. `targetReachable` deliberately stays `unknown` rather than fabricate a health probe. Active connection count is observable; errors are bounded generic descriptions without target response bytes. Refresh list/status after connecting. No renewal API: request a fresh lease explicitly. No automatic reconnect or byte/HTTP request replay. Channel failure closes all affected streams; an ambiguous application outcome remains ambiguous.

Loopback is not per-tab authentication. Other local processes and potentially browser pages can access the listener. Do not forward sensitive services without authorization. Same-user local malware is outside this boundary; forwarding does not weaken Chrome web security. The relay can see TCP bytes; this is not operator-blind encryption. A malicious agent can implement its own capability peer and source bytes elsewhere; declared target enforcement is a property of our trusted connector, not proof about arbitrary agent software.

## Protocol and lifecycle

- Exact scope: `(browserId, tokenId, sessionKey, instanceId)`, provided by authenticated control admission, not an arbitrary session string.
- Two independently random 256-bit role grants per lease; only hashes held by the gateway. One successful upgrade per role; replay rejected. The role/resource is derived from the grant, never URL fields. Origin-bearing browser requests are rejected. Strict TLS verification in the client.
- Separate binary WSS channel, not the browser command socket. Frame header: one opcode byte + uint32 big-endian stream ID; at most 16 KiB data. Opcodes: open/data/FIN/reset/credit/ready/ping/pong. Strict malformed-frame rejection. Stream IDs monotonically increase and never recycle in a lease.
- 64 KiB directional credit per stream, replenished only after socket write completion; paused/pull-mode local reads. 32 streams/lease; 2 MiB sender queue cap; gateway fails closed at Bun backpressure rather than accumulating a relay queue. Reset/half-close are explicit. Full lease byte budget 1 GiB. No resumption buffering.
- 128 global leases, 8 per exact scope, browser plugin maximum 8 pending/active leases. 15-minute absolute maximum lifetime; 10-second heartbeat, 35-second stale-peer detection, 120-second TCP idle timeout. No automatic extension on traffic.
- Expiry, connector loss, browser disconnect/pause, credential/session revocation and server shutdown close channels/listeners/streams. Runtime hooks implement disconnect/session end; **server integration must call `revoke` on all control-plane invalidation paths**. Pending plugin admission is generation-fenced.
- Process-local routing: **one server replica**. Server restart closes leases; there is no persistent capability authority, cross-replica routing, or restart-transparent stream claim.

Gateway integration: `createForwardingGateway({publicUrl,dispatch})` exports `create/list/stop/revoke/close`, `upgrade(request,server)`, and `websocket.open/message/close`. Route `/api/forward/v1` before ordinary fetch handling and dispatch by `ws.data.forward`. Keep transport limits bounded; wire runtime `forward.start`/`forward.stop`. Plugin factory: `createForwardPlugin({serverUrl})`, implementing RuntimePlugin and validating capability server/scope. Public command control uses native v3 scope; forwarding wire itself is v1.

## Real wstunnel spike (historical)

The automated runner and fixtures below were removed on 2026-10-21. Their results
remain historical design evidence, not executable testing instructions. Follow
[manual testing](manual-testing.md) for current product verification.

Pinned release: [erebe/wstunnel v11.0.0](https://github.com/erebe/wstunnel/releases/tag/v11.0.0), Linux amd64 archive `wstunnel_11.0.0_linux_amd64.tar.gz`:

```
sha256 9708a99717b5a951453c2ff7c14c25d3418d02ca7fcb96fdb382a8f2083bab5e
```

License at that tag: BSD 3-Clause, copyright Erèbe – Romain Gerard; LICENSE SHA256 `fbb93c6ebd04d1413b36fff9e3226028aeb0624c15e409e48f4b7e19573686c2`. Archive checksum was compared against the release asset digest and verified before execution. No binary is shipped in the package. Other platform artifacts were not executed and are not claimed tested.

Run reproducibly from this checkout after root/CLI dependencies are installed:

```sh
sh tests/native-forward-run.sh          # real local WSS and protocol suite
sh tests/native-forward-run.sh --spike  # Linux amd64 + sudo unshare/ip/nsenter required
```

The runner creates one exact owned temp directory with a manifest, synthetic private capability/header files, ephemeral CA and signed server certificate; **TLS checks remain enabled**. No host trust-store changes. The net-context fixture insists it is inside a fresh `unshare -n`; veth pairs/routes live only in that private namespace. It records and waits every child process, then deletes only the exact invocation directory. No Kubernetes/host networking changes, persistent network namespace names, or unrelated cleanup.

Measured results on Linux x64, Bun 1.4.2 and Node 24.16.0 (agent CLI):

1. Real `wstunnel server` with exact header, Tcp protocol, port and 127.0.0.1/32 restriction; real client `--tls-verify-certificate --http-headers-file ... -R tcp://127.0.0.1:PORT:127.0.0.1:TARGET wss://localhost:SERVER`: 81,920-byte echo exact. **The listener is in the server's network context.** After client death the listener was still bound; default reverse-server idle timeout is 180 seconds. A restriction file alone is not immediate lease revocation.
2. Browser-local restricted wstunnel WSS server reached through an authenticated outbound first-party bridge (opaque TLS bytes; no wstunnel protocol emulation). Browser and agent were in different network namespaces; the central relay had no browser listener. Actual generic client/server moved 1 MiB exactly with the reverse listener on browser loopback. This requires a browser-local wstunnel server, both bridge endpoints, grant routing and process lifecycle in addition to the agent wstunnel process.
3. An initial wstunnel echo test sent FIN before reading its response and received an incomplete response. The successful generic bridge comparison deliberately waits for the echo before FIN; it is **not** evidence of wstunnel half-close equivalence. The first-party implementation passed the same 1 MiB EOF-before-response scenario. Initial TLS fixture also required a proper CA-signed leaf rather than using a CA certificate as server leaf; verification was never disabled to make it pass.
4. First-party-only test used two independent browser namespaces both binding **43871**, two agent namespaces both targeting **3333**, and one separate relay namespace: both 1 MiB echoes and half-closes passed, relay port 43871 absent. This tests actual placement/isolation, not two differently numbered listeners on one host.

A central per-lease wstunnel server was not built as a second candidate: the working browser-local prototype already establishes that a separate browser leg, lifecycle and relay are required. Per-lease central processes would additionally retain that browser leg and consume a process/listener allocation per lease without removing our authority checks.

Approximate cost: first-party production is a few hundred TypeScript lines plus tests, two WSS endpoint channels per lease, bounded stream state, no helper subprocess. Generic integration adds release-specific binaries for each supported OS/architecture, distribution/checksum/license handling, restricted local-server launch/config/reload/exit supervision, TLS/bridge plumbing and immediate process-level lease teardown. Keeping both would duplicate lifecycle surface. Therefore select first-party and keep wstunnel **only as a reproducible test spike**.

## Verification and limits

Passing suite: protocol malformed/oversized frames, wrong bearer/origin/replay, all four scope fields, excessive credit/quota/TTL; real verified WSS, four concurrent 2 MiB slow echo streams on both IPv4 and IPv6, FIN/EOF, HTTP keep-alive, OAuth-shaped callback query bytes, WebSocket/HMR text and 256 KiB frames, same-host conflict, explicit revocation, expiry and connector death/no reconnect, idle heartbeat interval. A bundled real Node 24.16.0 agent CLI using a 0600 capability file passed a 1 MiB half-close exchange over verified WSS. The separate Linux network-context proof and real generic spike are described above.

Not claimed: macOS/Windows execution, real Chrome OAuth authorization, a production reverse proxy's idle behavior or a full deployed proxy route, extended soak/fault-injection/memory profiling, end-to-end host firewall/NAT appliances. Both peers are outbound in the isolated topology, but namespaces are not two physical machines. WSS is real TLS to the application server; deployment reverse-proxy verification remains a release gate. The tested bundled Node helper and Bun runtime fixtures do not replace packed npm CLI/deployed integration tests. No transparent recovery or exactly-once HTTP semantics are promised.
