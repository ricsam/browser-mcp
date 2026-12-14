import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { clientCliCommands } from "./native-cli";

export type IconName =
  | "browser"
  | "grid"
  | "key"
  | "shield"
  | "activity"
  | "plus"
  | "arrow"
  | "copy"
  | "check"
  | "close"
  | "logout"
  | "refresh"
  | "search"
  | "settings"
  | "github"
  | "external"
  | "alert"
  | "eye"
  | "chevron";
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactNode> = {
    browser: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
      </>
    ),
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="2" />
        <rect x="14" y="3" width="7" height="7" rx="2" />
        <rect x="3" y="14" width="7" height="7" rx="2" />
        <rect x="14" y="14" width="7" height="7" rx="2" />
      </>
    ),
    key: (
      <>
        <circle cx="8" cy="8" r="5" />
        <path d="m12 12 9 9m-4-4 3-3m-6 0 3-3" />
      </>
    ),
    shield: (
      <>
        <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z" />
        <path d="m8 12 3 3 5-6" />
      </>
    ),
    activity: <path d="M2 12h5l3-8 4 16 3-8h5" />,
    plus: <path d="M12 5v14M5 12h14" />,
    arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
    copy: (
      <>
        <rect x="8" y="8" width="13" height="13" rx="2" />
        <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    logout: (
      <>
        <path d="M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M9 12h12m-4-4 4 4-4 4" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 7a9 9 0 1 0 1 8M20 3v5h-5" />
      </>
    ),
    search: (
      <>
        <circle cx="10" cy="10" r="7" />
        <path d="m15 15 6 6" />
      </>
    ),
    settings: (
      <>
        <path d="M4 7h16M4 17h16" />
        <rect x="7" y="4" width="4" height="6" rx="1" />
        <rect x="14" y="14" width="4" height="6" rx="1" />
      </>
    ),
    github: (
      <path d="M9 19c-4 1-4-2-6-2m12 5v-4a3.5 3.5 0 0 0-1-3c3 0 6-1 6-5a4 4 0 0 0-1-3c0-1 0-2-.5-3-2 0-3 1-3 1a11 11 0 0 0-7 0S7 4 5 4c-.5 1-.5 2-.5 3A4 4 0 0 0 3 10c0 4 3 5 6 5a3.5 3.5 0 0 0-1 3v4" />
    ),
    external: (
      <>
        <path d="M14 3h7v7m0-7L10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" />
      </>
    ),
    alert: (
      <>
        <path d="m10.3 4-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3l-8-14a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4m0 4h.01" />
      </>
    ),
    chevron: <path d="m9 5 7 7-7 7" />,
    eye: (
      <>
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

export function Brand() {
  return (
    <a className="brand" href="/" aria-label="Browser MCP home">
      <span className="brand-mark">
        <Icon name="browser" size={23} />
      </span>
      <span>
        Browser<span className="brand-secondary">MCP</span>
      </span>
    </a>
  );
}

export function Notice({
  children,
  kind = "error",
}: {
  children: ReactNode;
  kind?: "error" | "warning" | "info" | "success";
}) {
  return (
    <div
      className={`notice ${kind}`}
      role={kind === "error" ? "alert" : "status"}
    >
      <Icon
        name={
          kind === "success" ? "check" : kind === "info" ? "shield" : "alert"
        }
      />
      <div>{children}</div>
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" />
      {label}
    </div>
  );
}

export function Empty({
  icon = "browser",
  title,
  children,
  action,
}: {
  icon?: IconName;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={28} />
      </span>
      <h3>{title}</h3>
      <p>{children}</p>
      {action}
    </div>
  );
}

export function Modal({
  title,
  description,
  children,
  onClose,
  busy = false,
  wide = false,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current;
    dialog?.showModal();
    // React's autoFocus runs before a closed dialog becomes focusable.
    // Focus the first form field only after showModal, including StrictMode remounts.
    dialog
      ?.querySelector<HTMLElement>('input:not([type="checkbox"]), select')
      ?.focus();
    return () => {
      dialog?.close();
      previous?.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal${wide ? " modal-wide" : ""}`}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="modal-heading">
        <div>
          <div className="eyebrow">BROWSER MCP</div>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close dialog"
          onClick={onClose}
          disabled={busy}
        >
          <Icon name="close" />
        </button>
      </div>
      {description && (
        <p id={descId} className="modal-description">
          {description}
        </p>
      )}
      {children}
    </dialog>
  );
}

export function CopyButton({
  value,
  label = "Copy",
}: {
  value: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <button
        type="button"
        className="button secondary small"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setError(false);
          } catch {
            setError(true);
          }
        }}
      >
        <Icon name={copied ? "check" : "copy"} size={15} />
        {copied ? "Copied" : label}
      </button>
      <span className="sr-only" role="status">
        {copied ? `${label} successful` : ""}
      </span>
      {error && (
        <span className="copy-error" role="alert">
          Clipboard unavailable. Select and copy the value manually.
        </span>
      )}
    </>
  );
}

export function SecretModal({
  secret,
  onClose,
}: {
  secret: {
    kind: "connection" | "mcp";
    value: string;
    browserName: string;
    mcpUrl?: string;
  };
  onClose: () => void;
}) {
  const config = secret.mcpUrl
    ? JSON.stringify(
        {
          mcpServers: {
            "browser-mcp": {
              url: secret.mcpUrl,
              headers: { Authorization: `Bearer ${secret.value}` },
            },
          },
        },
        null,
        2,
      )
    : "";
  return (
    <Modal
      title={
        secret.kind === "mcp"
          ? "Your MCP token is ready"
          : "Connect your browser"
      }
      description={`Credentials for ${secret.browserName}. Copy them now — they cannot be shown again after closing this dialog.`}
      onClose={onClose}
      wide
    >
      <Notice kind="warning">
        <strong>Full browser access. Keep this secret.</strong>
        <br />
        Anyone with this credential can control this browser, access signed-in
        sessions, and run arbitrary JavaScript. Only use trusted clients;
        untrusted pages may try to influence your AI. Never paste credentials
        into a chat or commit them to code.
      </Notice>
      {secret.kind === "connection" && (
        <p>
          This is a browser connection credential, not an MCP token.
          The current CLI uses device pairing, not manual token import. After
          rotation, stop the CLI and follow operator recovery instructions to
          remove only its exact saved credential and pair again.
        </p>
      )}
      {secret.mcpUrl && (
        <div className="secret-field">
          <div className="field-heading">
            <span>MCP endpoint · this browser only</span>
            <CopyButton value={secret.mcpUrl} label="Copy URL" />
          </div>
          <code className="secret-value">{secret.mcpUrl}</code>
        </div>
      )}
      <div className="secret-field">
        <div className="field-heading">
          <span>
            {secret.kind === "mcp"
              ? "MCP bearer token"
              : "Browser connection token"}
          </span>
          <CopyButton value={secret.value} label="Copy token" />
        </div>
        <code className="secret-value" tabIndex={0}>
          {secret.value}
        </code>
      </div>
      {config && (
        <div className="secret-field">
          <div className="field-heading">
            <span>MCP client configuration</span>
            <CopyButton value={config} label="Copy config" />
          </div>
          <pre className="config-code" tabIndex={0}>
            {config}
          </pre>
          <p className="field-hint">
            For clients that support remote Streamable HTTP with bearer headers.
            This configuration contains the token; store it securely.
          </p>
        </div>
      )}
      {secret.mcpUrl && (
        <div className="secret-field">
          <div className="field-heading">
            <span>Command-line client</span>
            <CopyButton
              value={clientCliCommands(secret.mcpUrl)}
              label="Copy commands"
            />
          </div>
          <pre className="config-code" tabIndex={0}>
            {clientCliCommands(secret.mcpUrl)}
          </pre>
          <p className="field-hint">
            Drives this browser from a shell or a coding agent with the same
            tools. <code>login</code> asks for the token without showing it and
            saves it in a private file.
          </p>
        </div>
      )}
      <div className="modal-actions">
        <span className="field-hint">
          Shown once. Stored only in memory here.
        </span>
        <button className="button primary" onClick={onClose}>
          I’ve saved it securely <Icon name="check" size={17} />
        </button>
      </div>
    </Modal>
  );
}
