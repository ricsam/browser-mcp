# Browser MCP Helm chart

Install a single Browser MCP server with optional bundled PostgreSQL. Chart 0.3.33 remains community-only and selects the public 0.3.33 server image. 0.3.33 adds performance recordings, performance counters and error stacks for agents, and keeps the database schema of 0.3.32. 0.3.32 lets the command-line client sign in by the browser owner's approval and adds read-only MCP tokens. It changed the database schema (version 4: a scope column on tokens and a table of sign-in requests), which the chart's migration Job applies when you upgrade from 0.3.31 or older: back up the database first. The 0.3.31 migration refuses schema 4, so going back to 0.3.31 afterwards needs that backup. The server runs on Bun 1.4.5 as since 0.3.30 (Better Auth 1.7.27 for sign-in, as in 0.3.28); a private root CA trusted through `NODE_EXTRA_CA_CERTS` must carry `basicConstraints CA:TRUE` and `keyUsage keyCertSign`. It keeps the other tools and behaviour of release 0.3.26, the HTTP sign-ins and phone takeover of release 0.3.25 and the agent tools of release 0.3.24. Use matching CLI 0.3.33. Native protocol 3, templates and configuration are unchanged.

**Upgrade notice:** internal pages, local files and the Browser MCP dashboard are no longer blanket-blocked, subject to Chrome's own limits. Keep administrative sign-ins outside automated profiles unless deliberately delegated. See the [security guide](https://browser-mcp.mintlify.site/security).

Add the chart repository and download the 0.3.33 chart:

```sh
helm repo add browser-mcp https://charts.browser-mcp.click
helm repo update
helm pull browser-mcp/browser-mcp --version 0.3.33
```

See the [Helm installation guide](https://browser-mcp.mintlify.site/helm) for step-by-step configuration.

## Required values

```yaml
secrets:
  existingSecret: browser-mcp-secrets
config:
  publicUrl: https://browser.example.com
```

Install in a **dedicated namespace**, never `default`. All namespaced resources use `.Release.Namespace`; the chart does not create the namespace or credentials.

The existing Secret must contain `DATABASE_URL`, `AUTH_SECRET`, and `SETTINGS_ENCRYPTION_KEY`. Bundled PostgreSQL additionally needs `POSTGRES_PASSWORD` (or its own `postgresql.existingSecret` and `passwordKey`). Key names can be mapped with `secrets.keys`. Generate independent strong values; do not use example passwords. Secret material never belongs in values.

For release `browser` in namespace `browser-mcp`, default bundled DB DNS is `browser-browser-mcp-postgres.browser-mcp.svc`; the default database and user are `browser_mcp`. Set DATABASE_URL to this host with matching credentials, URL-encoding the password. Set `postgresql.enabled=false` to use your existing external database instead.

## Browser connections

Configure HTTPS and preserve the public Host header through your proxy. Do not expose the signed-in dashboard under additional, unprotected hostnames. Pair a dedicated Chrome profile with the [native CLI](https://browser-mcp.mintlify.site/native-cli). Transfer and forwarding streams do not transparently resume after server restart.

## Ordering and safety

- One server replica is enforced; Recreate avoids two WebSocket owners during upgrades. No HPA/multi-worker operation is supported.
- Bundled PostgreSQL stores its data on a 10Gi ReadWriteOnce PVC from the cluster's default StorageClass. Set `postgresql.persistence.storageClass` to use another class; choose it before the first install, because StatefulSet volume claim templates cannot be changed later. Set `postgresql.enabled=false` to use an external database instead.
- Each release revision runs a **normal revision-named migration Job** that waits for authenticated database query success before running `bun dist/migrate.js`. A pre-install hook would deadlock before a bundled DB exists.
- The Deployment's init container waits for that exact Job's Complete condition before starting `bun dist/server.js`. Read-only namespace RBAC is limited to `get` on the one Job. Its projected API credential is not mounted into the application container.
- Do not delete the current successful migration Job: restarted app pods need it. Use Helm for upgrades so release revisions change; do not apply repeated `helm template` output as upgrades.
- Migrations must be compatible with old-server shutdown during upgrade. Automatic rollback does not revert database schema.
- `nodeSelector` and `tolerations` are shared by server, bundled PostgreSQL and migration Job. Empty defaults leave all pods unpinned.
- Non-root, read-only root filesystem, dropped capabilities, no privilege escalation, seccomp, resources, startup/liveness/readiness probes are included.
- Ingress uses the cluster's default IngressClass unless `ingress.className` is set. Configure a TLS Secret with `ingress.tls`, or terminate HTTPS at an upstream proxy.

## Validate before install

```sh
helm lint ./browser-mcp-0.3.33.tgz --strict --namespace browser-mcp -f values-production.yaml
helm template browser ./browser-mcp-0.3.33.tgz --namespace browser-mcp \
  -f values-production.yaml > /tmp/browser-mcp-rendered.yaml
# Only after the dedicated namespace exists:
kubectl apply --dry-run=server -f /tmp/browser-mcp-rendered.yaml
helm upgrade --install browser ./browser-mcp-0.3.33.tgz --namespace browser-mcp \
  -f values-production.yaml --wait --wait-for-jobs --timeout 20m
kubectl -n browser-mcp get jobs,pods,pvc
kubectl -n browser-mcp rollout status deployment/browser-browser-mcp --timeout=20m
# Bundled database only:
kubectl -n browser-mcp rollout status statefulset/browser-browser-mcp-postgres --timeout=10m
```

Check events/logs, successful migration, Bound PVCs, Ready pods, and public health/readiness. Complete a harmless browser MCP request before declaring success. Back up database and encryption keys before upgrades; StatefulSet volumes can outlive uninstall.

See the [documentation](https://browser-mcp.mintlify.site) for authentication, security and operations guidance.
