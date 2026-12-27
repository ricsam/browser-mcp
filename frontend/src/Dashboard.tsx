import { useEffect, useState } from "react";
import { browserPath, dateTime } from "./api";
import type { AuditEvent, Browser, Config, Token, User } from "./api";
import { BrowserActions } from "./BrowserActions";
import type { BrowserAction } from "./BrowserActions";
import { nativeBrowserCommands } from "./native-cli";
import { OidcAdmin } from "./OidcAdmin";
import { Empty, Icon, Loading, Notice } from "./ui";
import { useResource } from "./useResource";
import { watchPath } from "./watch/paths";

export function Dashboard({
  user,
  config,
  page,
  onConfigChanged,
}: {
  user: User;
  config: Config;
  page: "browsers" | "settings";
  onConfigChanged: () => void;
}) {
  const browsers = useResource<{ browsers: Browser[] }>("/api/browsers", 15000);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [action, setAction] = useState<BrowserAction | null>(null);
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState("");
  const list = browsers.data?.browsers ?? [];
  const active = list.find((browser) => browser.id === selected) ?? list[0];
  const filtered = list.filter((browser) =>
    browser.name.toLowerCase().includes(search.toLowerCase()),
  );
  const connected = list.filter((browser) => browser.connected).length;
  function refresh() {
    browsers.reload();
    setVersion((value) => value + 1);
  }
  if (page === "settings")
    return <OidcAdmin user={user} config={config} onSaved={onConfigChanged} />;
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">YOUR CONTROL CENTER</div>
          <h1>Browsers</h1>
          <p>Your browser sessions, securely connected to your AI.</p>
        </div>
        <div className="heading-actions">
          <button
            className="button secondary"
            onClick={refresh}
            disabled={browsers.loading}
          >
            <Icon name="refresh" size={17} />
            <span>Refresh</span>
          </button>
          <button
            className="button primary"
            onClick={() => setAction({ kind: "create" })}
          >
            <Icon name="plus" size={18} />
            Add browser
          </button>
        </div>
      </div>
      <div className="overview-grid">
        <Stat
          icon="browser"
          title="Registered browsers"
          value={browsers.data ? String(list.length).padStart(2, "0") : "—"}
          note="Private to your account"
        />
        <Stat
          icon="activity"
          title="Connected now"
          value={browsers.data ? String(connected).padStart(2, "0") : "—"}
          note={
            connected ? "Runtime connected" : "Start the native CLI"
          }
          live={connected > 0}
        />
        <div className="overview-security">
          <span className="stat-icon">
            <Icon name="shield" size={21} />
          </span>
          <div>
            <h3>Your browser, your boundaries.</h3>
            <p>
              Credentials are browser-scoped. Revoke access whenever you need
              to.
            </p>
          </div>
        </div>
      </div>
      {browsers.error && (
        <Notice>
          {browsers.error} {browsers.data && "Showing the last loaded status."}{" "}
          <button className="text-button" onClick={refresh}>
            Try again
          </button>
        </Notice>
      )}
      {notice && (
        <div className="dismissible-notice">
          <Notice kind="success">{notice}</Notice>
          <button
            className="icon-button"
            aria-label="Dismiss notification"
            onClick={() => setNotice("")}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
      {!browsers.data && browsers.loading ? (
        <div className="panel">
          <Loading label="Loading your browsers…" />
        </div>
      ) : browsers.data && list.length === 0 ? (
        <div className="panel onboarding">
          <div className="onboarding-copy">
            <span className="eyebrow green">LET’S GET CONNECTED</span>
            <h2>
              Your dedicated Chrome,
              <br />
              connected to your AI.
            </h2>
            <p>
              Launch a private Chrome profile with the native CLI. Sign in only
              to accounts needed for your task; your everyday profile stays separate.
            </p>
            <button
              className="button primary"
              onClick={() => setAction({ kind: "create" })}
            >
              <Icon name="plus" size={18} />
              Add your first browser
            </button>
          </div>
          <ol className="setup-steps">
            <li>
              <span>01</span>
              <div>
                <h3>Start the native runtime</h3>
                <pre className="config-code" tabIndex={0}><code>{nativeBrowserCommands(window.location.origin).quickStart}</code></pre>
                <p>npx downloads and runs the CLI without a global install. Requires Node.js 22.14+ and installed Chrome on macOS or Linux.</p>
              </div>
            </li>
            <li>
              <span>02</span>
              <div>
                <h3>Approve the device request</h3>
                <p>Open the CLI’s approval URL, sign in, and explicitly approve the browser.</p>
              </div>
            </li>
            <li>
              <span>03</span>
              <div>
                <h3>Bring your MCP client</h3>
                <p>
                  Generate an expiring token and copy the client configuration.
                </p>
              </div>
            </li>
          </ol>
        </div>
      ) : (
        browsers.data && (
          <section
            className="browser-workspace"
            aria-label="Browser management"
          >
            <div className="browser-inventory">
              <div className="inventory-heading">
                <h2>
                  Your browsers{" "}
                  <span className="count-badge">{list.length}</span>
                </h2>
                <span className="field-hint">Status refreshes every 15s</span>
              </div>
              <label className="search-field">
                <Icon name="search" size={17} />
                <input
                  aria-label="Search browsers"
                  placeholder="Find a browser…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <div className="browser-list">
                {filtered.length === 0 ? (
                  <p className="no-matches">No browsers match “{search}”.</p>
                ) : (
                  filtered.map((browser) => (
                    <button
                      className={`browser-card${active?.id === browser.id ? " selected" : ""}`}
                      key={browser.id}
                      onClick={() => setSelected(browser.id)}
                      aria-pressed={active?.id === browser.id}
                    >
                      <div className="browser-card-top">
                        <span
                          className={`browser-icon${browser.connected ? " connected" : ""}`}
                        >
                          <Icon name="browser" size={23} />
                        </span>
                        <Status connected={browser.connected} />
                      </div>
                      <h3>{browser.name}</h3>
                      <div className="browser-card-bottom">
                        <span>
                          {browser.installation?.updateRequired
                            ? "CLI update required"
                            : browser.connected
                            ? "Ready to use"
                            : browser.lastSeenAt
                              ? `Last seen ${dateTime(browser.lastSeenAt)}`
                              : "Waiting for connection"}
                        </span>
                        <Icon name="chevron" size={16} />
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>
            {active && (
              <BrowserDetail
                key={active.id}
                browser={active}
                version={version}
                onAction={setAction}
              />
            )}
          </section>
        )
      )}
      <div className="page-security-note">
        <Icon name="shield" size={16} />
        <p>
          Only connect trusted clients. MCP access includes signed-in sessions
          and arbitrary JavaScript execution.
        </p>
      </div>
      {action && (
        <BrowserActions
          action={action}
          onClose={() => setAction(null)}
          onChanged={(deletedId) => {
            if (deletedId) setSelected(null);
            refresh();
            setNotice(
              {
                create: "Browser registered. Save your new connection token.",
                rename: "Browser name updated.",
                delete: "Browser deleted and access removed.",
                rotate:
                  "Connection credential rotated. Reconnect your native runtime.",
                generate: "MCP token created. Save it securely.",
                revoke: "MCP token revoked.",
                cli: "",
              }[action.kind],
            );
          }}
        />
      )}
    </>
  );
}

function Stat({
  icon,
  title,
  value,
  note,
  live = false,
}: {
  icon: "browser" | "activity";
  title: string;
  value: string;
  note: string;
  live?: boolean;
}) {
  return (
    <div className="stat-card">
      <div className="stat-label">
        <span>{title}</span>
        <Icon name={icon} size={18} />
      </div>
      <div className="stat-bottom">
        <strong>{value}</strong>
        <span>
          {live && <span className="status-dot" />}
          {note}
        </span>
      </div>
    </div>
  );
}
function Status({ connected }: { connected: boolean }) {
  return (
    <span className={`status-badge ${connected ? "online" : "offline"}`}>
      <span className="status-dot" />
      {connected ? "Connected" : "Offline"}
    </span>
  );
}

function BrowserDetail({
  browser,
  version,
  onAction,
}: {
  browser: Browser;
  version: number;
  onAction: (action: BrowserAction) => void;
}) {
  const [tab, setTab] = useState<"tokens" | "activity" | "connection">(
    "tokens",
  );
  return (
    <div className="browser-detail panel">
      <div className="detail-heading">
        <div>
          <div className="eyebrow">BROWSER DETAILS</div>
          <h2>{browser.name}</h2>
          <div className="detail-subtitle">
            <Status connected={browser.connected} />
            <span>Added {dateTime(browser.createdAt)}</span>
          </div>
        </div>
        <div className="detail-heading-actions">
          <a
            className="button primary small"
            href={watchPath(browser.id)}
            aria-label={`Watch ${browser.name} live`}
            title="Watch the agent operate this browser (live view)"
          >
            <Icon name="eye" size={16} />
            Watch
          </a>
          <button
            className="button secondary small"
            onClick={() => onAction({ kind: "rename", browser })}
          >
            Rename
          </button>
        </div>
      </div>
      {browser.installation?.updateRequired && (
        <div className="notice warning" role="status">
          <span>
            <strong>Update the Browser MCP CLI.</strong> This browser
            runs version {browser.installation.version}, which does not support
            the current tools. Stop the runtime, install an operator-verified
            compatible release, and restart the same profile. Unsupported actions fail closed.
          </span>
        </div>
      )}
      <div
        className="detail-tabs"
        role="tablist"
        aria-label="Browser details"
        onKeyDown={(event) => {
          if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          const tabs = ["tokens", "activity", "connection"] as const;
          const index = tabs.indexOf(tab);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? 2
                : (index + (event.key === "ArrowRight" ? 1 : 2)) % 3;
          setTab(tabs[next]);
          document.getElementById(`tab-${tabs[next]}`)?.focus();
        }}
      >
        {(
          [
            { id: "tokens", name: "MCP tokens", icon: "key" },
            { id: "activity", name: "Activity", icon: "activity" },
            { id: "connection", name: "Connection", icon: "settings" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            id={`tab-${item.id}`}
            role="tab"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            aria-controls={`panel-${item.id}`}
            onClick={() => setTab(item.id)}
          >
            <Icon name={item.icon} size={17} />
            {item.name}
          </button>
        ))}
      </div>
      <div
        className="detail-content"
        role="tabpanel"
        id={`panel-${tab}`}
        aria-labelledby={`tab-${tab}`}
        tabIndex={0}
      >
        {tab === "tokens" && (
          <TokenList browser={browser} version={version} onAction={onAction} />
        )}
        {tab === "activity" && <AuditList browser={browser} />}
        {tab === "connection" && (
          <div className="connection-settings">
            <div className="section-heading">
              <div>
                <h3>Native installation</h3>
                <p>One connection credential. One browser.</p>
              </div>
              <Icon name="browser" />
            </div>
            <dl className="metadata">
              <div>
                <dt>Browser ID</dt>
                <dd>
                  <code>{browser.id}</code>
                </dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <Status connected={browser.connected} />
                </dd>
              </div>
              <div>
                <dt>Last seen</dt>
                <dd>{dateTime(browser.lastSeenAt)}</dd>
              </div>
              {browser.installation && (
                <>
                  <div><dt>CLI version</dt><dd>{browser.installation.version}{browser.installation.updateRequired && " (update required)"}</dd></div>
                  <div><dt>Protocol</dt><dd>{browser.installation.protocol}</dd></div>
                  <div><dt>Capabilities</dt><dd>{browser.installation.capabilities.length ? browser.installation.capabilities.join(", ") : "None advertised"}</dd></div>
                </>
              )}
              <div>
                <dt>Server URL</dt>
                <dd>
                  <code>{window.location.origin}</code>
                </dd>
              </div>
            </dl>
            <Notice kind="info">
              Saved connection tokens are never displayed. If you’ve lost yours,
              revoke access and follow operator recovery instructions for a new device pairing.
              Manual token import is not supported.
              Locally pause, resume, inspect status, or stop using the CLI; remote clients cannot resume a local pause.
            </Notice>
            <div className="settings-action">
              <div>
                <h4>Rotate connection credential</h4>
                <p>Invalidates the old token and disconnects the native runtime.</p>
              </div>
              <button
                className="button secondary small"
                onClick={() => onAction({ kind: "rotate", browser })}
              >
                Rotate credential
              </button>
            </div>
            <div className="settings-action danger-zone">
              <div>
                <h4>Delete browser</h4>
                <p>Permanently remove this browser and all its access.</p>
              </div>
              <button
                className="button danger-quiet small"
                onClick={() => onAction({ kind: "delete", browser })}
              >
                Delete browser
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function TokenList({
  browser,
  version,
  onAction,
}: {
  browser: Browser;
  version: number;
  onAction: (action: BrowserAction) => void;
}) {
  const { data, loading, error, reload } = useResource<{ tokens: Token[] }>(
    `${browserPath(browser.id)}/tokens`,
    30000,
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    reload();
  }, [version, reload]);
  return (
    <>
      <div className="section-heading">
        <div>
          <h3>Client access</h3>
          <p>Expiring, revocable tokens for this browser only.</p>
        </div>
        <div className="section-actions">
          <button
            className="button secondary small"
            onClick={() => onAction({ kind: "cli", browser })}
            title="Sign in browser-mcp-client by approving a code, without copying a token"
          >
            Connect CLI
          </button>
          <button
            className="button primary small"
            onClick={() => onAction({ kind: "generate", browser })}
          >
            <Icon name="plus" size={16} />
            Generate token
          </button>
        </div>
      </div>
      {error && (
        <Notice>
          {error}{" "}
          <button className="text-button" onClick={reload}>
            Retry
          </button>
        </Notice>
      )}
      {!data && loading ? (
        <Loading label="Loading MCP tokens…" />
      ) : data?.tokens.length === 0 ? (
        <Empty icon="key" title="No MCP tokens yet">
          Generate a token to connect your AI client; the token and
          ready-to-copy configuration are shown just once. The command-line
          client signs in with a code you approve instead (Connect CLI).
        </Empty>
      ) : (
        data && (
          <div className="table-scroll">
            <table>
              <caption className="sr-only">
                MCP tokens for {browser.name}
              </caption>
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Access</th>
                  <th>Status</th>
                  <th>Expires</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.tokens.map((token) => {
                  const state = token.revokedAt
                    ? "Revoked"
                    : new Date(token.expiresAt).getTime() <= now
                      ? "Expired"
                      : "Active";
                  return (
                    <tr key={token.id}>
                      <td>
                        <strong className="token-name">{token.name}</strong>
                        <span className="table-secondary">
                          Created {dateTime(token.createdAt)}
                        </span>
                      </td>
                      <td>
                        <span className={`token-scope ${token.scope === "read" ? "scope-read" : "scope-full"}`}>
                          {token.scope === "read" ? "Read only" : "Full control"}
                        </span>
                      </td>
                      <td>
                        <span className={`token-state ${state.toLowerCase()}`}>
                          {state}
                        </span>
                      </td>
                      <td>
                        <time dateTime={token.expiresAt}>
                          {dateTime(token.expiresAt)}
                        </time>
                      </td>
                      <td>
                        {!token.revokedAt && (
                          <button
                            className="text-button danger-text"
                            aria-label={`Revoke ${token.name}`}
                            onClick={() =>
                              onAction({ kind: "revoke", browser, token })
                            }
                          >
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}
      <div className="detail-footnote">
        <Icon name="shield" size={15} />
        Token values are hidden permanently after creation.
      </div>
    </>
  );
}

function AuditList({ browser }: { browser: Browser }) {
  const { data, loading, error, reload } = useResource<{
    events: AuditEvent[];
  }>(`${browserPath(browser.id)}/audit`, 15000);
  return (
    <>
      <div className="section-heading">
        <div>
          <h3>Recent activity</h3>
          <p>Tool, result, and time. Never page content or credentials.</p>
        </div>
        <button
          className="icon-button"
          aria-label="Refresh activity"
          onClick={reload}
          disabled={loading}
        >
          <Icon name="refresh" size={18} />
        </button>
      </div>
      {error && (
        <Notice>
          {error}{" "}
          <button className="text-button" onClick={reload}>
            Retry
          </button>
        </Notice>
      )}
      {!data && loading ? (
        <Loading label="Loading recent activity…" />
      ) : data?.events.length === 0 ? (
        <Empty icon="activity" title="Nothing to report yet">
          Recent tool calls will appear here when an MCP client uses this
          browser.
        </Empty>
      ) : (
        data && (
          <div className="audit-list">
            {data.events.map((event) => (
              <div className="audit-event" key={event.id}>
                <span className="audit-icon">
                  <Icon name="activity" size={17} />
                </span>
                <div>
                  <code>{event.tool}</code>
                  <time dateTime={event.createdAt}>
                    {dateTime(event.createdAt)}
                  </time>
                </div>
                <span
                  className={`token-state ${["success", "ok"].includes(event.status) ? "active" : ["error", "failed"].includes(event.status) ? "error" : ""}`}
                >
                  {event.status}
                </span>
              </div>
            ))}
          </div>
        )
      )}
    </>
  );
}
