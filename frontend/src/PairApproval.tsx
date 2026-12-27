import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, formatUserCode, isUserCode, messageOf } from "./api";
import type { PairingRequest, User } from "./api";
import { Icon, Notice } from "./ui";

/** A date and time to the second, with its time zone: the owner approves an exact expiry. */
function exactTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" });
}
function remaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * /pair: the browser's owner enters the code a command-line client shows (browser-mcp-client
 * login), reviews the request (browser, client name, access, token expiry) and approves or
 * denies it. The client receives the token directly; it is never shown here.
 */
export function PairApproval({ user }: { user: User }) {
  const [code, setCode] = useState("");
  const [request, setRequest] = useState<PairingRequest | null>(null);
  const [result, setResult] = useState<"approved" | "denied" | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const expiresAt = request ? new Date(request.expiresAt).getTime() : 0;
  const expired = !!request && (!Number.isFinite(expiresAt) || expiresAt <= now);
  const full = request?.scope === "full";

  async function lookUp(event: FormEvent) {
    event.preventDefault();
    if (busy || !isUserCode(code)) return;
    setBusy(true);
    setError("");
    try {
      setRequest(
        await api<PairingRequest>("/api/pairing/review", {
          method: "POST",
          body: { userCode: code },
        }),
      );
      setConsent(false);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  async function decide(approve: boolean) {
    if (!request || busy || expired || (approve && full && !consent)) return;
    setBusy(true);
    setError("");
    try {
      const decision = await api<{ status: "approved" | "denied" }>(
        "/api/pairing/decision",
        {
          method: "POST",
          body: { id: request.id, userCode: request.userCode, approve },
        },
      );
      setResult(decision.status);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  function startOver() {
    setRequest(null);
    setResult(null);
    setCode("");
    setConsent(false);
    setError("");
  }

  if (result)
    return (
      <section className="panel approval-card">
        <span
          className={`approval-symbol${result === "approved" ? " approved" : " denied"}`}
        >
          <Icon name={result === "approved" ? "check" : "close"} size={31} />
        </span>
        <div className="eyebrow">COMMAND-LINE SIGN-IN</div>
        <h1>
          {result === "approved" ? "Sign-in approved" : "Sign-in denied"}
        </h1>
        <p className="approval-intro">
          {result === "approved"
            ? `Return to the terminal: the client receives its token directly and saves it privately. Revoke it any time under MCP tokens of ${request?.browser.name ?? "the browser"}.`
            : "No token was issued. The client stops waiting and reports that you denied it."}
        </p>
        <a className="button primary full" href="/">
          Go to browsers
          <Icon name="arrow" size={17} />
        </a>
        <button className="button secondary full" onClick={startOver}>
          Enter another code
        </button>
      </section>
    );

  if (request)
    return (
      <section className="panel approval-card" aria-live="polite">
        <span className="approval-symbol">
          <Icon name="key" size={31} />
        </span>
        <div className="eyebrow">COMMAND-LINE SIGN-IN</div>
        <h1>Approve this sign-in?</h1>
        <p className="approval-intro">
          A command-line client asks for an MCP token for one of your
          browsers. Approve only a request you, or an agent you asked, just
          started, and only if the terminal shows the same code.
        </p>
        {error && <Notice>{error}</Notice>}
        <dl className="metadata device-metadata">
          <div>
            <dt>Code</dt>
            <dd>
              <code>{request.userCode}</code>
            </dd>
          </div>
          <div>
            <dt>Browser</dt>
            <dd>
              <strong>{request.browser.name}</strong>
              <br />
              <code>{request.browser.id}</code>
            </dd>
          </div>
          <div>
            <dt>Client</dt>
            <dd>
              <bdi>{request.clientName}</bdi>
            </dd>
          </div>
          <div>
            <dt>Access</dt>
            <dd>
              {full ? (
                <>
                  <span className="token-scope scope-full">Full control</span> Every
                  tool: clicking, typing and navigating in signed-in sessions,
                  files, downloads and arbitrary JavaScript.
                </>
              ) : (
                <>
                  <span className="token-scope scope-read">Read only</span> Lists
                  tabs and reads pages as password-masked outlines. It cannot
                  click, type, navigate, open or close tabs, take screenshots
                  or run JavaScript.
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>Token expires</dt>
            <dd>
              <time dateTime={request.tokenExpiresAt}>
                {exactTime(request.tokenExpiresAt)}
              </time>
            </dd>
          </div>
          <div>
            <dt>Request expires</dt>
            <dd>
              {expired ? (
                "Expired"
              ) : (
                <>
                  in {remaining(expiresAt - now)} (
                  <time dateTime={request.expiresAt}>
                    {new Date(request.expiresAt).toLocaleTimeString()}
                  </time>
                  )
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>Account</dt>
            <dd>{user.email}</dd>
          </div>
        </dl>
        {expired ? (
          <Notice kind="warning">
            This request expired. Run <code>browser-mcp-client login</code>{" "}
            again for a new code.
          </Notice>
        ) : full ? (
          <>
            <Notice kind="warning">
              <strong>Full browser control.</strong> The client can act in
              this browser’s signed-in sessions and run arbitrary JavaScript.
              Approve only clients you trust, and be careful with instructions
              from untrusted pages.
            </Notice>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
                disabled={busy}
              />
              <span>
                I started this request and want to give this client full
                control of {request.browser.name}.
              </span>
            </label>
          </>
        ) : (
          <Notice kind="info">
            The token goes to the client directly and is never shown, here or
            in the terminal. Revoke it any time under MCP tokens of{" "}
            {request.browser.name}.
          </Notice>
        )}
        <div className="approval-actions">
          <button
            className="button secondary"
            disabled={busy || expired}
            onClick={() => void decide(false)}
          >
            Deny
          </button>
          <button
            className="button primary"
            disabled={busy || expired || (full && !consent)}
            onClick={() => void decide(true)}
          >
            {busy
              ? "Saving…"
              : full
                ? "Approve full control"
                : "Approve read-only access"}
            <Icon name="check" size={18} />
          </button>
        </div>
        <button className="text-button pair-start-over" onClick={startOver}>
          Enter another code
        </button>
      </section>
    );

  return (
    <section className="panel approval-card">
      <span className="approval-symbol">
        <Icon name="key" size={31} />
      </span>
      <div className="eyebrow">COMMAND-LINE SIGN-IN</div>
      <h1>Connect a command-line client</h1>
      <p className="approval-intro">
        Enter the code that <code>browser-mcp-client login</code> shows in the
        terminal, or that an agent gave you. You can only approve requests for
        browsers in your account.
      </p>
      {error && <Notice>{error}</Notice>}
      <form className="form-stack" onSubmit={(event) => void lookUp(event)}>
        <fieldset disabled={busy}>
          <label htmlFor="pair-code">
            Sign-in code
            <input
              id="pair-code"
              className="pair-code-input"
              value={code}
              placeholder="XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              autoFocus
              inputMode="text"
              maxLength={9}
              onChange={(event) => {
                setCode(formatUserCode(event.target.value));
                setError("");
              }}
            />
          </label>
          <button
            className="button primary full"
            type="submit"
            disabled={busy || !isUserCode(code)}
          >
            {busy ? "Checking…" : "Continue"}
            <Icon name="arrow" size={17} />
          </button>
        </fieldset>
      </form>
      <p className="field-hint">
        Codes expire 10 minutes after the client shows them. Nothing is
        approved until you review the request and choose Approve.
      </p>
    </section>
  );
}
