import { useEffect, useState } from "react";
import { api, dateTime, isDeviceCode, messageOf } from "./api";
import type { Device, User } from "./api";
import { Icon, Loading, Notice } from "./ui";
import { useResource } from "./useResource";

export function DeviceApproval({
  code,
  user,
}: {
  code: string | null;
  user: User;
}) {
  if (!isDeviceCode(code))
    return (
      <section className="panel approval-card">
        <span className="empty-icon">
          <Icon name="alert" size={30} />
        </span>
        <h1>Invalid connection link</h1>
        <p>
          This link is missing a valid device code. Start a new sign-in request
          from the Browser MCP CLI.
        </p>
        <a className="button secondary" href="/">
          Back to browsers
        </a>
      </section>
    );
  return <Approval code={code} user={user} />;
}
function Approval({ code, user }: { code: string; user: User }) {
  const { data, loading, error, reload } = useResource<Device>(
    `/api/device/${encodeURIComponent(code)}`,
  );
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState(false);
  const [actionError, setActionError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const expiresAt = data ? new Date(data.expiresAt).getTime() : 0;
  const expired = !!data && (!Number.isFinite(expiresAt) || expiresAt <= now);
  const completed =
    approved || data?.status === "approved" || data?.status === "consumed";
  async function approve() {
    if (!consent || expired || data?.status !== "pending") return;
    setBusy(true);
    setActionError("");
    try {
      await api(`/api/device/${encodeURIComponent(code)}/approve`, {
        method: "POST",
      });
      setApproved(true);
    } catch (cause) {
      setActionError(messageOf(cause));
      reload();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel approval-card">
      <span className={`approval-symbol${completed ? " approved" : ""}`}>
        <Icon name={completed ? "check" : "browser"} size={31} />
      </span>
      <div className="eyebrow">BROWSER CONNECTION REQUEST</div>
      <h1>{completed ? "Browser approved" : "Connect this browser?"}</h1>
      <p className="approval-intro">
        {completed
          ? "Return to your Browser MCP CLI to finish connecting. You can safely close this tab."
          : "A browser is asking to connect to your account. Only approve a request you just started."}
      </p>
      {error && (
        <Notice>
          {error}{" "}
          <button className="text-button" onClick={reload}>
            Try again
          </button>
        </Notice>
      )}
      {actionError && <Notice>{actionError}</Notice>}
      {!data && loading && <Loading label="Checking the connection request…" />}
      {data && (
        <dl className="metadata device-metadata">
          <div>
            <dt>Browser name</dt>
            <dd>{data.name}</dd>
          </div>
          <div>
            <dt>Account</dt>
            <dd>{user.email}</dd>
          </div>
          <div>
            <dt>Request expires</dt>
            <dd>{dateTime(data.expiresAt)}</dd>
          </div>
          <div>
            <dt>Request code</dt>
            <dd>
              <code>{code}</code>
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              {completed ? "Approved" : expired ? "Expired" : data.status}
            </dd>
          </div>
        </dl>
      )}
      {completed ? (
        <>
          <Notice kind="success">
            Connection approved. The credential is delivered directly to the
            requesting native runtime, never through this URL.
          </Notice>
          <a className="button primary full" href="/">
            Go to browsers
            <Icon name="arrow" size={17} />
          </a>
        </>
      ) : (
        data &&
        !error && (
          <>
            {expired || data.status !== "pending" ? (
              <Notice kind="warning">
                {expired
                  ? "This request has expired."
                  : "This request is no longer awaiting approval."}{" "}
                Start a new request from the CLI.
              </Notice>
            ) : (
              <>
                <Notice kind="warning">
                  <strong>Approve only your own browser.</strong>
                  <br />
                  This registers the requesting browser to your account. MCP
                  access can control tabs, access signed-in sessions, and
                  execute arbitrary JavaScript. Treat page instructions as
                  untrusted.
                </Notice>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                    disabled={busy}
                  />
                  <span>
                    I started this request and consent to connecting this
                    browser to my account.
                  </span>
                </label>
                <button
                  className="button primary full"
                  disabled={!consent || busy || expired || loading}
                  onClick={() => void approve()}
                >
                  {busy ? "Approving…" : "Approve connection"}
                  <Icon name="check" size={18} />
                </button>
              </>
            )}
            <a href="/" className="button secondary full">
              {expired ? "Back to browsers" : "Cancel — don’t connect"}
            </a>
            <p className="field-hint">
              Cancel leaves the request unapproved. It expires automatically.
            </p>
          </>
        )
      )}
    </section>
  );
}
