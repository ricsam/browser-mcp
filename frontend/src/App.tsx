import { useEffect, useState } from "react";
import { api, ApiError, isDeviceCode, messageOf } from "./api";
import type { Config, User } from "./api";
import { Auth } from "./Auth";
import { Dashboard } from "./Dashboard";
import { DeviceApproval } from "./DeviceApproval";
import { PairApproval } from "./PairApproval";
import { Brand, Icon, Loading, Notice } from "./ui";
import { watchPath } from "./watch/paths";
import { WatchPage } from "./watch/WatchPage";
import "./App.css";

type Session = { user: User; edition: Config["edition"] };
function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [loggingOut, setLoggingOut] = useState(false);
  const connect = window.location.pathname.replace(/\/$/, "") === "/connect";
  // Command-line sign-in: the owner enters the code browser-mcp-client login shows.
  const pair = window.location.pathname.replace(/\/$/, "") === "/pair";
  const code = new URLSearchParams(window.location.search).get("code");
  const watchId =
    /^\/watch\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(
      window.location.pathname,
    )?.[1] ?? null;
  const returnPath =
    connect && isDeviceCode(code)
      ? `/connect?code=${encodeURIComponent(code)}`
      : pair
        ? "/pair"
        : watchId
          ? watchPath(watchId)
          : "/";
  const page =
    window.location.pathname.replace(/\/$/, "") === "/settings"
      ? "settings"
      : "browsers";
  const knownPath =
    !!watchId ||
    ["/", "/settings", "/settings/", "/connect", "/connect/", "/pair", "/pair/"].includes(
      window.location.pathname,
    );

  const [revision, setRevision] = useState(0);
  const retry = () => {
    setLoading(true);
    setError("");
    setRevision((value) => value + 1);
  };
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api<Config>("/api/config", { signal: controller.signal }),
      api<Session>("/api/me", {
        signal: controller.signal,
        allowUnauthorized: true,
      }).catch((cause) => {
        if (cause instanceof ApiError && cause.status === 401) return null;
        throw cause;
      }),
    ])
      .then(([nextConfig, nextSession]) => {
        if (!controller.signal.aborted) {
          setConfig(nextConfig);
          setSession(nextSession);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(messageOf(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [revision]);
  useEffect(() => {
    const onExpired = () => {
      setSession(null);
      setExpired(true);
    };
    const online = () => setOffline(false);
    const offline = () => setOffline(true);
    window.addEventListener("session-expired", onExpired);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      window.removeEventListener("session-expired", onExpired);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, []);
  async function onSignedIn() {
    const nextSession = await api<Session>("/api/me", {
      allowUnauthorized: true,
    });
    setSession(nextSession);
    setExpired(false);
    void api<Config>("/api/config")
      .then(setConfig)
      .catch(() => {});
  }
  async function logout() {
    setLoggingOut(true);
    setError("");
    try {
      await api("/api/auth/sign-out", { method: "POST", body: {} });
      setSession(null);
      setExpired(false);
      // A full navigation also clears all once-only secrets and sensitive form state.
      window.location.assign(returnPath);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setLoggingOut(false);
    }
  }
  const network = offline ? (
    <div className="offline-banner" role="alert">
      <Icon name="alert" size={16} />
      You’re offline. Changes cannot be saved until your connection returns.
    </div>
  ) : null;
  if (loading)
    return (
      <>
        <a className="skip-link" href="#main-content">
          Skip to content
        </a>
        {network}
        <div className="startup">
          <Brand />
          <main id="main-content">
            <Loading label="Opening your workspace…" />
          </main>
        </div>
      </>
    );
  if (!config)
    return (
      <div className="startup">
        <Brand />
        <main id="main-content" className="startup-error">
          <h1>Unable to open your workspace</h1>
          <Notice>{error || "Configuration could not be loaded."}</Notice>
          <button className="button primary" onClick={retry}>
            <Icon name="refresh" size={17} />
            Try again
          </button>
        </main>
      </div>
    );
  if (!session)
    return (
      <>
        <a className="skip-link" href="#main-content">
          Skip to content
        </a>
        {network}
        {error && (
          <div className="global-error">
            <Notice>{error}</Notice>
          </div>
        )}
        <Auth
          config={config}
          onSignedIn={onSignedIn}
          sessionExpired={expired}
          returnPath={returnPath}
        />
      </>
    );
  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {network}
      <div className="app-shell">
        <aside className="sidebar">
          <div className="sidebar-top">
            <Brand />
            <div className="workspace-switch">
              <span className="workspace-avatar">
                {config.edition === "managed" ? "M" : "C"}
              </span>
              <div>
                <strong>
                  {config.edition === "managed"
                    ? "Personal workspace"
                    : "Community workspace"}
                </strong>
                <span>{config.edition} edition</span>
              </div>
              <Icon name="shield" size={16} />
            </div>
            <div className="nav-label">WORKSPACE</div>
            <nav aria-label="Main navigation">
              <a
                className={`nav-item${!connect && !pair && !watchId && page === "browsers" && knownPath ? " active" : ""}`}
                href="/"
                aria-current={
                  !connect && !pair && !watchId && page === "browsers" && knownPath
                    ? "page"
                    : undefined
                }
              >
                <Icon name="grid" size={19} />
                Browsers
                <Icon name="chevron" size={15} />
              </a>
              {config.edition === "community" &&
                session.user.role === "admin" && (
                  <a
                    className={`nav-item${page === "settings" ? " active" : ""}`}
                    href="/settings"
                    aria-current={page === "settings" ? "page" : undefined}
                  >
                    <Icon name="settings" size={19} />
                    Authentication
                  </a>
                )}
              {connect && (
                <a
                  className="nav-item active"
                  href={returnPath}
                  aria-current="page"
                >
                  <Icon name="browser" size={19} />
                  Device approval
                </a>
              )}
              {pair && (
                <a
                  className="nav-item active"
                  href="/pair"
                  aria-current="page"
                >
                  <Icon name="key" size={19} />
                  Command-line sign-in
                </a>
              )}
              {watchId && (
                <a
                  className="nav-item active"
                  href={returnPath}
                  aria-current="page"
                >
                  <Icon name="eye" size={19} />
                  Live view
                </a>
              )}
            </nav>
          </div>
          <div className="sidebar-bottom">
            <div className="sidebar-tip">
              <Icon name="shield" size={21} />
              <h3>Access is in your hands.</h3>
              <p>
                Every token is scoped to one browser. Review access regularly.
              </p>
            </div>
            <div className="user-profile">
              <span className="user-avatar">
                {(session.user.name || session.user.email)
                  .slice(0, 1)
                  .toUpperCase()}
              </span>
              <div>
                <strong>{session.user.name || "Your account"}</strong>
                <span title={session.user.email}>{session.user.email}</span>
              </div>
              <button
                className="icon-button"
                onClick={() => void logout()}
                disabled={loggingOut}
                aria-label={loggingOut ? "Signing out" : "Sign out"}
                title="Sign out"
              >
                <Icon name="logout" size={18} />
              </button>
            </div>
          </div>
        </aside>
        <div className="main-shell">
          <header className="topbar">
            <div className="breadcrumb">
              Workspace <Icon name="chevron" size={13} />
              <span>
                {connect
                  ? "Device approval"
                  : pair
                    ? "Command-line sign-in"
                    : watchId
                      ? "Live view"
                      : page === "settings"
                        ? "Authentication"
                        : "Browsers"}
              </span>
            </div>
            <div className="topbar-right">
              <span className="edition-badge">{config.edition}</span>
              <span className="account-label">
                {session.user.role === "admin"
                  ? "Administrator"
                  : "Personal account"}
              </span>
            </div>
          </header>
          <main id="main-content" className="main-content">
            {error && <Notice>{error}</Notice>}
            {!knownPath ? (
              <div className="panel restricted">
                <h1>Page not found</h1>
                <p>Let’s get you back to your browsers.</p>
                <a className="button primary" href="/">
                  Back to browsers
                </a>
              </div>
            ) : connect ? (
              <DeviceApproval code={code} user={session.user} />
            ) : pair ? (
              <PairApproval user={session.user} />
            ) : watchId ? (
              <WatchPage browserId={watchId} />
            ) : (
              <Dashboard
                user={session.user}
                config={config}
                page={page}
                onConfigChanged={() => {
                  void api<Config>("/api/config")
                    .then(setConfig)
                    .catch((cause) => setError(messageOf(cause)));
                }}
              />
            )}
          </main>
          <footer className="app-footer">
            <span>
              Browser MCP <span className="footer-dot">·</span> Your browser,
              connected.
            </span>
            <span>Private by design. Powerful by permission.</span>
          </footer>
        </div>
      </div>
    </>
  );
}
export default App;
