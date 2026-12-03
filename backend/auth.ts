import { betterAuth } from "better-auth";
import { APIError, isAPIError } from "better-auth/api";
import edition from "@edition";
import { pool } from "./db";
import { HttpError, publicUrl, rateLimit, readJson, requireSameOrigin } from "./security";
import type { AuthState, EditionName } from "./editions/types";

export interface SessionUser { id: string; name: string; email: string; role: "admin" | "user" }
export const getEdition = (): EditionName => edition.name;
export const getAuthConfig = async () => {
  const { signupEnabled, githubEnabled, oidcEnabled } = await edition.getAuthState();
  return { edition: edition.name, signupEnabled, githubEnabled, oidcEnabled };
};

function buildAuth(state: AuthState) {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must contain at least 32 random characters");
  const url = publicUrl();
  return betterAuth({
    appName: "Browser MCP",
    baseURL: url.origin,
    basePath: "/api/auth",
    secret,
    database: pool,
    trustedOrigins: [url.origin],
    ...state.options,
    account: {
      encryptOAuthTokens: true,
      accountLinking: { enabled: false, disableImplicitLinking: true, trustedProviders: [] },
    },
    user: { additionalFields: {
      role: { type: ["admin", "user"], required: false, defaultValue: "user", input: false, returned: true },
    } },
    session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 24 * 7 },
    advanced: {
      useSecureCookies: url.protocol === "https:",
      cookiePrefix: "browser-mcp",
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax", secure: url.protocol === "https:" },
      trustedProxyHeaders: false,
      // Only the managed edition names its client-IP headers; the community
      // edition may run without a proxy that sets them, so it keeps Better
      // Auth's default and never trusts CF-Connecting-IP.
      ...(edition.ipAddressHeaders ? { ipAddress: { ipAddressHeaders: edition.ipAddressHeaders } } : {}),
    },
    // Never forward raw database/provider errors (which can include secrets) to logs.
    logger: { disabled: true },
    onAPIError: { onError(error) {
      // better-call otherwise logs non-API exceptions even when the Better Auth
      // logger is disabled. Convert them before the router's fallback logger.
      if (isAPIError(error)) return;
      if (error && typeof error === "object" && "code" in error && error.code === "23514") throw new APIError("FORBIDDEN", { message: "Password registration is closed" });
      throw new APIError("INTERNAL_SERVER_ERROR", { message: "Authentication failed" });
    } },
    rateLimit: { enabled: true, window: 60, max: 100 },
    databaseHooks: {
      user: { create: { before: async (user, context) => {
        if (context?.path === "/sign-up/email") {
          const current = await edition.getAuthState();
          if (!current.signupEnabled) throw new APIError("FORBIDDEN", { message: "Password registration is closed" });
        }
        return { data: { ...user, role: edition.initialRole } };
      } } },
      account: { create: { before: async (account) => {
        const allowed = edition.name === "managed" ? ["github"] : ["credential", "oidc"];
        if (!allowed.includes(account.providerId)) throw new APIError("FORBIDDEN", { message: "Provider is not enabled" });
      } } },
    },
  });
}
let cached: { revision: string; auth: ReturnType<typeof buildAuth> } | undefined;
export async function getAuth() {
  const state = await edition.getAuthState();
  if (!cached || cached.revision !== state.revision) cached = { revision: state.revision, auth: buildAuth(state) };
  return cached.auth;
}

// Session validation does not depend on live OIDC discovery. An unavailable or
// incorrectly configured IdP must not lock the bootstrap admin out of settings.
let sessionAuth: ReturnType<typeof buildAuth> | undefined;
function getSessionAuth() {
  return sessionAuth ??= buildAuth({ revision: "session", signupEnabled: false, githubEnabled: false, oidcEnabled: false, options: { emailAndPassword: { enabled: edition.name === "community", disableSignUp: true, minPasswordLength: 12, maxPasswordLength: 128 }, socialProviders: {}, plugins: [] } });
}
export async function getSessionUser(request: Request): Promise<SessionUser | null> {
  const session = await getSessionAuth().api.getSession({ headers: request.headers });
  if (!session) return null;
  const { rows } = await pool.query('SELECT id,name,email,role FROM "user" WHERE id=$1', [session.user.id]);
  return rows[0] ?? null;
}

/**
 * The signed-in dashboard user and the Better Auth session id. Live-view
 * tickets are bound to the session so the relay can end a view when the user
 * signs out or the session expires.
 */
export async function getSessionIdentity(request: Request): Promise<{ userId: string; sessionId: string } | null> {
  const session = await getSessionAuth().api.getSession({ headers: request.headers });
  if (!session?.session?.id || !session.user?.id) return null;
  return { userId: session.user.id, sessionId: session.session.id };
}

export async function handleAuthRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.slice("/api/auth".length);
  // Only OAuth code callbacks are cross-origin navigations. We use query-mode
  // callbacks; no cross-site POST exception or login CSRF bypass is necessary.
  const callback = path === (edition.name === "managed" ? "/callback/github" : "/oauth2/callback/oidc") || (edition.name === "community" && path === "/callback/oidc");
  if (request.method !== "GET") requireSameOrigin(request);
  // Global cap remains effective even without a trusted proxy IP header. Better
  // Auth adds its finer IP/path limits; forwarded headers never bypass this cap.
  if (request.method === "POST" && (path.startsWith("/sign-in/") || path.startsWith("/sign-up/"))) rateLimit("auth-login", 100);
  const safeGet = ["/get-session", "/ok", "/error"];
  const safePost = ["/sign-in/email", "/sign-up/email", "/sign-in/social", "/sign-in/oauth2", "/sign-out", "/change-password", "/revoke-session", "/revoke-sessions", "/revoke-other-sessions"];
  if (!(request.method === "GET" && (callback || safeGet.includes(path))) && !(request.method === "POST" && safePost.includes(path))) throw new HttpError(404, "Auth endpoint not found");
  if (edition.name === "managed" && ["/sign-in/email", "/sign-up/email", "/change-password", "/sign-in/oauth2"].includes(path)) throw new HttpError(403, "Managed edition supports GitHub login only");
  let forwarded = request;
  if (request.method === "POST") {
    const body = await readJson(request);
    if (path === "/sign-in/social" || path === "/sign-in/oauth2") {
      const provider = path === "/sign-in/oauth2" ? body.providerId : body.provider;
      if (provider !== (edition.name === "managed" ? "github" : "oidc")) throw new HttpError(400, "Provider is not enabled");
      // Only server-side code flow. No direct client-supplied provider tokens.
      if (body.idToken !== undefined) throw new HttpError(400, "Use the authorization code sign-in flow");
      if (path === "/sign-in/oauth2") {
        url.pathname = "/api/auth/sign-in/social";
        body.provider = "oidc";
        delete body.providerId;
      }
    }
    if (path === "/sign-up/email" && !(await edition.getAuthState()).signupEnabled) throw new HttpError(403, "Password registration is closed");
    forwarded = new Request(url.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
  } else if (path === "/oauth2/callback/oidc") {
    url.pathname = "/api/auth/callback/oidc";
    forwarded = new Request(url.toString(), request);
  }
  const providerIndependent = ["/get-session", "/sign-in/email", "/sign-out", "/change-password", "/revoke-session", "/revoke-sessions", "/revoke-other-sessions", "/ok", "/error"];
  const auth = providerIndependent.includes(path) ? getSessionAuth() : await getAuth();
  return auth.handler(forwarded);
}

export async function getOidcSettings() {
  if (!edition.getOidcSettings) throw new HttpError(404, "OIDC settings are not available in this edition");
  return edition.getOidcSettings();
}
export async function updateOidcSettings(body: Record<string, unknown>) {
  if (!edition.updateOidcSettings) throw new HttpError(404, "OIDC settings are not available in this edition");
  await edition.updateOidcSettings(body);
}
