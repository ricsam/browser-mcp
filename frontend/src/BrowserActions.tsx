import { useState } from "react";
import type { FormEvent } from "react";
import { api, browserPath, messageOf } from "./api";
import type { Browser, Token } from "./api";
import { nativeBrowserCommands } from "./native-cli";
import { CopyButton, Icon, Modal, Notice, SecretModal } from "./ui";

export type BrowserAction =
  | { kind: "create" }
  | { kind: "rename" | "delete" | "rotate" | "generate"; browser: Browser }
  | { kind: "revoke"; browser: Browser; token: Token };
type Secret = {
  kind: "connection" | "mcp";
  value: string;
  browserName: string;
  mcpUrl?: string;
};

export function BrowserActions({
  action,
  onClose,
  onChanged,
}: {
  action: BrowserAction;
  onClose: () => void;
  onChanged: (deletedId?: string) => void;
}) {
  const [name, setName] = useState(
    action.kind === "rename" ? action.browser.name : "",
  );
  const [days, setDays] = useState("30");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState<Secret | null>(null);
  const title = {
    create: "Add a browser",
    rename: "Rename browser",
    delete: "Delete this browser?",
    rotate: "Rotate connection credential?",
    generate: "Generate MCP token",
    revoke: "Revoke this token?",
  }[action.kind];
  const description =
    action.kind === "create"
      ? "Manual registration: save the one-time connection credential securely for the native runtime. For guided pairing, run browser-mcp browser start instead."
      : action.kind === "generate"
        ? `Create browser-scoped access to ${action.browser.name} for an MCP client.`
        : action.kind === "revoke"
          ? `Revoke “${action.token.name}” for ${action.browser.name}.`
          : `Manage ${action.browser.name}.`;
  const destructive = ["delete", "rotate", "revoke"].includes(action.kind);
  const needsConsent = destructive || action.kind === "generate";
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (needsConsent && !confirmed) return;
    setError("");
    setBusy(true);
    try {
      if (action.kind === "create") {
        const result = await api<{ browser: Browser; connectionToken: string }>(
          "/api/browsers",
          { method: "POST", body: { name: name.trim() } },
        );
        setSecret({
          kind: "connection",
          value: result.connectionToken,
          browserName: result.browser.name,
        });
      } else if (action.kind === "rename") {
        await api(browserPath(action.browser.id), {
          method: "PATCH",
          body: { name: name.trim() },
        });
      } else if (action.kind === "delete") {
        await api(browserPath(action.browser.id), { method: "DELETE" });
      } else if (action.kind === "rotate") {
        const result = await api<{ connectionToken: string }>(
          `${browserPath(action.browser.id)}/connection-token`,
          { method: "POST" },
        );
        setSecret({
          kind: "connection",
          value: result.connectionToken,
          browserName: action.browser.name,
        });
      } else if (action.kind === "generate") {
        const result = await api<{ token: string; id: string; mcpUrl: string }>(
          `${browserPath(action.browser.id)}/tokens`,
          {
            method: "POST",
            body: { name: name.trim(), expiresInDays: Number(days) },
          },
        );
        setSecret({
          kind: "mcp",
          value: result.token,
          browserName: action.browser.name,
          mcpUrl: result.mcpUrl,
        });
      } else if (action.kind === "revoke") {
        await api(
          `${browserPath(action.browser.id)}/tokens/${encodeURIComponent(action.token.id)}`,
          { method: "DELETE" },
        );
      }
      onChanged(action.kind === "delete" ? action.browser.id : undefined);
      if (!["create", "generate", "rotate"].includes(action.kind)) onClose();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }
  if (action.kind === "create") {
    const commands = nativeBrowserCommands(window.location.origin);
    return (
      <Modal title="Pair a native browser" description="Run this on the machine running Chrome." onClose={onClose}>
        <p>Requires Node.js 22.14+ (with npm/npx) and installed Google Chrome on macOS or Linux. Linux needs a graphical display.</p>
        <div className="secret-field">
          <div className="field-heading">
            <span>Download and run · no global install needed</span>
            <CopyButton value={commands.quickStart} label="Copy launch command" />
          </div>
          <pre className="config-code" tabIndex={0}><code>{commands.quickStart}</code></pre>
          <p className="field-hint">npx downloads the latest published CLI when needed. Confirm its install prompt if asked.</p>
        </div>
        <details className="cli-install-alternative">
          <summary>Prefer a global install?</summary>
          <div className="field-heading">
            <span>Install once, then launch with browser-mcp</span>
            <CopyButton value={commands.installAndStart} label="Copy install commands" />
          </div>
          <pre className="config-code" tabIndex={0}><code>{commands.installAndStart}</code></pre>
        </details>
        <p>Open the printed approval URL, sign in and explicitly approve. The browser appears here after pairing. Keep the terminal running; Ctrl-C closes its Chrome. Your everyday profile stays separate.</p>
        <Notice kind="warning">Only connect trusted clients to task-specific accounts.</Notice>
        <button className="button primary" onClick={onClose}>Done</button>
      </Modal>
    );
  }
  if (secret)
    return (
      <SecretModal
        secret={secret}
        onClose={() => {
          setSecret(null);
          onClose();
        }}
      />
    );
  return (
    <Modal
      title={title}
      description={description}
      onClose={onClose}
      busy={busy}
    >
      <form onSubmit={submit} className="form-stack">
        {error && <Notice>{error}</Notice>}
        <fieldset disabled={busy}>
          {["create", "rename", "generate"].includes(action.kind) && (
            <label>
              {action.kind === "generate" ? "Token name" : "Browser name"}
              <input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={
                  action.kind === "generate"
                    ? "e.g. Claude Desktop"
                    : "e.g. Work Chrome"
                }
              />
            </label>
          )}
          {action.kind === "generate" && (
            <>
              <label>
                Expires after
                <select
                  value={days}
                  onChange={(event) => setDays(event.target.value)}
                >
                  <option value="1">1 day</option>
                  <option value="7">7 days</option>
                  <option value="30">30 days</option>
                  <option value="90">90 days</option>
                  <option value="365">365 days</option>
                </select>
              </label>
              <Notice kind="warning">
                <strong>This token grants full browser control.</strong> A
                client can access signed-in sessions, read pages, and run
                arbitrary JavaScript. Only share it with clients you trust, and
                be careful with instructions from untrusted pages.
              </Notice>
            </>
          )}
          {action.kind === "delete" && (
            <Notice kind="warning">
              This permanently deletes the browser and its access credentials.
              The connected native runtime will be disconnected, and MCP clients will
              lose access. This cannot be undone.
            </Notice>
          )}
          {action.kind === "rotate" && (
            <Notice kind="warning">
              The current connection token will stop working immediately and the
              browser will be disconnected. Manual token import is not supported by
              this CLI. Stop it, remove only its exact saved credential file, and
              pair again (a new registration). Existing MCP tokens for this
              registration are not replaced.
            </Notice>
          )}
          {action.kind === "revoke" && (
            <Notice kind="warning">
              Clients using this token will immediately lose access. Revocation
              cannot be undone; create a new token if access is needed again.
            </Notice>
          )}
          {needsConsent && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                required
              />
              <span>
                {action.kind === "generate"
                  ? "I understand this grants access to my signed-in browser."
                  : "I understand the consequences and want to continue."}
              </span>
            </label>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              className={`button ${destructive ? "danger" : "primary"}`}
              type="submit"
              disabled={
                busy ||
                (needsConsent && !confirmed) ||
                (["create", "rename", "generate"].includes(action.kind) &&
                  !name.trim())
              }
            >
              {busy
                ? "Saving…"
                : {
                    create: "Create browser",
                    rename: "Save name",
                    delete: "Delete browser",
                    rotate: "Rotate credential",
                    generate: "Generate token",
                    revoke: "Revoke token",
                  }[action.kind]}
              {!destructive && <Icon name="arrow" size={16} />}
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}
