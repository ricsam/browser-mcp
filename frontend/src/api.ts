export interface Config {
  edition: "managed" | "community";
  githubEnabled: boolean;
  oidcEnabled: boolean;
  signupEnabled: boolean;
}
export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
}
export interface Browser {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  connected: boolean;
  /** What the connected native runtime advertised; null while offline. */
  installation?: {
    version: string;
    protocol: number;
    capabilities: string[];
    updateRequired: boolean;
  } | null;
}
export interface Token {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}
export interface AuditEvent {
  id: string;
  tool: string;
  status: string;
  createdAt: string;
}
export interface OidcSettings {
  enabled: boolean;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
}
export interface Device {
  name: string;
  expiresAt: string;
  status: string;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    allowUnauthorized?: boolean;
  } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers:
        options.body === undefined
          ? { Accept: "application/json" }
          : { Accept: "application/json", "Content-Type": "application/json" },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new ApiError(
      "Unable to reach Browser MCP. Check your connection and try again.",
      0,
    );
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && !options.allowUnauthorized)
      window.dispatchEvent(new Event("session-expired"));
    const message =
      typeof payload?.error === "string"
        ? payload.error
        : typeof payload?.message === "string"
          ? payload.message
          : response.status === 401
            ? "Your session has expired. Please sign in again."
            : `Request failed (${response.status}). Please try again.`;
    throw new ApiError(message, response.status);
  }
  if (payload === null)
    throw new ApiError(
      "The server returned an unexpected response. Please try again.",
      response.status,
    );
  return payload as T;
}

export const messageOf = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
export const browserPath = (id: string) =>
  `/api/browsers/${encodeURIComponent(id)}`;
export function dateTime(value: string | null) {
  if (!value) return "Never connected";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}
export const isDeviceCode = (code: string | null): code is string =>
  !!code &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(code);
