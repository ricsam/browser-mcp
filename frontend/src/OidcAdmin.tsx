import { useState } from "react";
import type { FormEvent } from "react";
import { api, messageOf } from "./api";
import type { Config, OidcSettings, User } from "./api";
import { CopyButton, Icon, Loading, Notice } from "./ui";
import { useResource } from "./useResource";

export function OidcAdmin({
  user,
  config,
  onSaved,
}: {
  user: User;
  config: Config;
  onSaved: () => void;
}) {
  if (config.edition !== "community" || user.role !== "admin")
    return (
      <div className="panel restricted">
        <Icon name="shield" size={36} />
        <h1>Administrator access required</h1>
        <p>OIDC settings are available to community administrators only.</p>
        <a href="/" className="button secondary">
          Back to browsers
        </a>
      </div>
    );
  return <AdminSettings onSaved={onSaved} />;
}
function AdminSettings({ onSaved }: { onSaved: () => void }) {
  const resource = useResource<OidcSettings>("/api/admin/oidc");
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">WORKSPACE SETTINGS</div>
          <h1>Authentication</h1>
          <p>A familiar, secure sign-in for your community.</p>
        </div>
        <span className="edition-badge">Administrator</span>
      </div>
      {resource.error && (
        <Notice>
          {resource.error}{" "}
          <button className="text-button" onClick={resource.reload}>
            Retry
          </button>
        </Notice>
      )}
      {!resource.data && resource.loading ? (
        <div className="panel">
          <Loading label="Loading authentication settings…" />
        </div>
      ) : (
        resource.data && <OidcForm initial={resource.data} onSaved={onSaved} />
      )}
    </>
  );
}
function OidcForm({
  initial,
  onSaved,
}: {
  initial: OidcSettings;
  onSaved: () => void;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [issuer, setIssuer] = useState(initial.issuer ?? "");
  const [clientId, setClientId] = useState(initial.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [hasSecret, setHasSecret] = useState(initial.hasClientSecret);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const callback = `${window.location.origin}/api/auth/oauth2/callback/oidc`;
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setSuccess(false);
    try {
      if (enabled || issuer.trim()) {
        let url: URL;
        try {
          url = new URL(issuer.trim());
        } catch {
          throw new Error(
            "Enter an absolute issuer URL, such as https://identity.example.com.",
          );
        }
        const localDev =
          import.meta.env.DEV &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
          url.protocol === "http:";
        if (url.protocol !== "https:" && !localDev)
          throw new Error(
            "The issuer must use HTTPS (HTTP localhost is allowed in development).",
          );
      }
      await api("/api/admin/oidc", {
        method: "PUT",
        body: {
          enabled,
          issuer: issuer.trim(),
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret } : {}),
        },
      });
      if (clientSecret.trim()) setHasSecret(true);
      setClientSecret("");
      setSuccess(true);
      onSaved();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="settings-grid">
      <form className="panel oidc-form form-stack" onSubmit={submit}>
        <div className="section-heading">
          <div className="section-title-icon">
            <span className="stat-icon">
              <Icon name="shield" />
            </span>
            <div>
              <h2>OpenID Connect</h2>
              <p>Connect your organization’s identity provider.</p>
            </div>
          </div>
        </div>
        {error && <Notice>{error}</Notice>}
        {success && (
          <Notice kind="success">
            OIDC settings saved.{" "}
            {enabled
              ? "SSO is enabled on the sign-in page."
              : "SSO is disabled."}
          </Notice>
        )}
        <fieldset disabled={busy}>
          <label className="toggle-row">
            <div>
              <strong>Enable single sign-on</strong>
              <span>Let members sign in with your OIDC provider.</span>
            </div>
            <input
              type="checkbox"
              role="switch"
              checked={enabled}
              onChange={(event) => {
                setEnabled(event.target.checked);
                setSuccess(false);
              }}
              aria-label="Enable single sign-on"
            />
          </label>
          <label>
            Issuer URL
            <input
              required={enabled}
              type="url"
              placeholder="https://identity.example.com"
              value={issuer}
              onChange={(event) => {
                setIssuer(event.target.value);
                setSuccess(false);
              }}
              autoComplete="off"
            />
            <span className="field-hint">
              The provider’s absolute HTTPS issuer URL, not the discovery
              document URL.
            </span>
          </label>
          <label>
            Client ID
            <input
              required={enabled}
              value={clientId}
              onChange={(event) => {
                setClientId(event.target.value);
                setSuccess(false);
              }}
              autoComplete="off"
              placeholder="Your OIDC client ID"
            />
          </label>
          <label>
            Client secret
            <span className="secret-indicator">
              {hasSecret ? "A secret is configured" : "No secret configured"}
            </span>
            <input
              type="password"
              value={clientSecret}
              onChange={(event) => {
                setClientSecret(event.target.value);
                setSuccess(false);
              }}
              autoComplete="new-password"
              placeholder={
                hasSecret
                  ? "Leave blank to keep the existing secret"
                  : "Enter the client secret"
              }
            />
            <span className="field-hint">
              Leave blank to preserve the existing encrypted secret. Saved
              values are never returned.
            </span>
          </label>
          <div className="form-footer">
            <span className="field-hint">Changes apply to this instance.</span>
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save settings"}
              <Icon name="check" size={17} />
            </button>
          </div>
        </fieldset>
      </form>
      <aside className="settings-help">
        <div className="panel">
          <Icon name="external" size={23} />
          <h3>Configure your provider</h3>
          <ol>
            <li>
              Create a confidential OAuth / OIDC client in your identity
              provider.
            </li>
            <li>Register the exact callback URL below.</li>
            <li>
              Add your issuer, client ID, and secret, then enable single
              sign-on.
            </li>
          </ol>
          <div className="field-heading">
            <span>Callback URL</span>
            <CopyButton value={callback} />
          </div>
          <code className="secret-value">{callback}</code>
        </div>
        <Notice kind="info">
          Keep your administrator email sign-in available while verifying SSO.
          Public email registration closes after the first account is created.
        </Notice>
      </aside>
    </div>
  );
}
