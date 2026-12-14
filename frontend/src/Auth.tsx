import { useState } from "react";
import type { FormEvent } from "react";
import { api, messageOf } from "./api";
import type { Config } from "./api";
import { Brand, Icon, Notice } from "./ui";

export function Auth({
  config,
  onSignedIn,
  sessionExpired,
  returnPath,
}: {
  config: Config;
  onSignedIn: () => Promise<void>;
  sessionExpired: boolean;
  returnPath: string;
}) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(
    new URLSearchParams(window.location.search).has("error")
      ? "Sign-in could not be completed. Please try again."
      : "",
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const callbackURL = new URL(returnPath, window.location.origin).href;

  async function social(provider: "github" | "oidc") {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ url?: string }>(
        provider === "github"
          ? "/api/auth/sign-in/social"
          : "/api/auth/sign-in/oauth2",
        {
          method: "POST",
          body: {
            ...(provider === "github"
              ? { provider: "github" }
              : { providerId: "oidc" }),
            callbackURL,
            errorCallbackURL: callbackURL,
          },
          allowUnauthorized: true,
        },
      );
      if (!result.url)
        throw new Error(
          "The sign-in provider did not return a redirect URL. Contact your administrator.",
        );
      const target = new URL(result.url, window.location.origin);
      if (!["https:", "http:"].includes(target.protocol))
        throw new Error("Invalid sign-in redirect URL.");
      window.location.assign(target.href);
    } catch (cause) {
      setError(messageOf(cause));
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api(
        register ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email",
        {
          method: "POST",
          body: {
            email: email.trim(),
            password,
            ...(register ? { name: name.trim() } : {}),
            callbackURL,
          },
          allowUnauthorized: true,
        },
      );
      setPassword("");
      await onSignedIn();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <header className="auth-header">
        <Brand />
        <span className="edition-badge">{config.edition} edition</span>
      </header>
      <main id="main-content" className="auth-layout">
        <section className="auth-story">
          <div className="eyebrow green">
            <span className="status-dot" /> YOUR BROWSER. YOUR CONTROL.
          </div>
          <h1>
            A real browser.
            <br />
            <span>For your AI.</span>
          </h1>
          <p>
            Bring your signed-in browser to the tools you already use. Connect
            securely, give your AI access, and stay in control.
          </p>
          <div className="connection-diagram" aria-hidden="true">
            <div>
              <Icon name="browser" size={30} />
              <span>Your browser</span>
            </div>
            <span className="diagram-line" />
            <div className="diagram-center">
              <Icon name="shield" size={32} />
            </div>
            <span className="diagram-line" />
            <div>
              <Icon name="activity" size={30} />
              <span>MCP client</span>
            </div>
          </div>
          <div className="auth-features">
            <div>
              <Icon name="shield" />
              <span>Browser-scoped credentials</span>
            </div>
            <div>
              <Icon name="key" />
              <span>Revocable access, anytime</span>
            </div>
            <div>
              <Icon name="activity" />
              <span>Transparent activity metadata</span>
            </div>
          </div>
          <p className="auth-security">
            Your browser sessions are powerful. Connect only clients you trust.
          </p>
        </section>
        <section className="auth-card" aria-labelledby="auth-title">
          <div className="card-symbol">
            <Icon
              name={returnPath.startsWith("/connect") ? "browser" : "key"}
              size={25}
            />
          </div>
          <h2 id="auth-title">
            {register ? "Set up your workspace" : "Welcome to Browser MCP"}
          </h2>
          <p>
            {returnPath.startsWith("/connect")
              ? "Sign in to review this browser’s connection request. Nothing is connected until you approve."
              : returnPath.startsWith("/pair")
                ? "Sign in as the browser’s owner to review a command-line client’s sign-in code. Nothing is approved until you choose Approve."
                : register
                  ? "The first account becomes the administrator of this community instance."
                  : "Sign in to manage your browsers and MCP access."}
          </p>
          {sessionExpired && (
            <Notice kind="warning">
              Your session ended. Sign in again to continue.
            </Notice>
          )}
          {error && <Notice>{error}</Notice>}
          {config.edition === "managed" ? (
            config.githubEnabled ? (
              <button
                className="button github full"
                disabled={busy}
                onClick={() => void social("github")}
              >
                <Icon name="github" />
                {busy ? "Connecting…" : "Continue with GitHub"}
                <Icon name="arrow" size={17} />
              </button>
            ) : (
              <Notice kind="warning">
                GitHub sign-in is not configured. Ask your administrator to
                enable it.
              </Notice>
            )
          ) : (
            <>
              {config.oidcEnabled && (
                <>
                  <button
                    className="button secondary full"
                    disabled={busy}
                    onClick={() => void social("oidc")}
                  >
                    <Icon name="shield" />
                    Continue with SSO
                    <Icon name="arrow" size={17} />
                  </button>
                  <div className="divider">
                    <span>or continue with email</span>
                  </div>
                </>
              )}
              <form onSubmit={submit} className="form-stack">
                <fieldset disabled={busy}>
                  {register && (
                    <label>
                      Your name
                      <input
                        required
                        autoComplete="name"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        maxLength={100}
                        placeholder="Alex Morgan"
                      />
                    </label>
                  )}
                  <label>
                    Email address
                    <input
                      required
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="you@company.com"
                    />
                  </label>
                  <label>
                    Password
                    <input
                      required
                      type="password"
                      autoComplete={
                        register ? "new-password" : "current-password"
                      }
                      minLength={register ? 8 : undefined}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder={
                        register
                          ? "At least 8 characters"
                          : "Enter your password"
                      }
                      maxLength={128}
                    />
                  </label>
                  <button className="button primary full" type="submit">
                    {busy
                      ? "Signing in…"
                      : register
                        ? "Create administrator account"
                        : "Sign in"}
                    <Icon name="arrow" size={17} />
                  </button>
                </fieldset>
              </form>
              {config.signupEnabled && (
                <p className="auth-toggle">
                  {register
                    ? "Already have an account?"
                    : "Setting up this instance?"}{" "}
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => {
                      setRegister(!register);
                      setError("");
                      setPassword("");
                    }}
                  >
                    {register ? "Sign in" : "Create first account"}
                  </button>
                </p>
              )}
              {!config.signupEnabled && (
                <p className="field-hint">
                  Email registration is closed.{" "}
                  {config.oidcEnabled
                    ? "New members can join with SSO."
                    : "Contact your administrator for access."}
                </p>
              )}
            </>
          )}
          <div className="auth-footnote">
            <Icon name="shield" size={16} /> Secure, cookie-based session. No
            credentials stored in your browser’s local storage.
          </div>
        </section>
      </main>
      <footer className="auth-footer">
        <span>Browser MCP</span>
        <span>Built for the browser you actually use.</span>
      </footer>
    </div>
  );
}
