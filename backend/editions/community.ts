import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { pool, transaction } from "../db";
import { decryptSecret, encryptSecret, HttpError, publicUrl } from "../security";
import type { EditionAdapter } from "./types";

function validateIssuer(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new HttpError(400, "Invalid issuer");
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpError(400, "Issuer must be an absolute HTTPS URL"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) throw new HttpError(400, "Issuer must be HTTPS (HTTP localhost is allowed in development)");
  return url.toString().replace(/\/$/, "");
}

const edition: EditionAdapter = {
  name: "community",
  initialRole: "admin", // PostgreSQL trigger atomically elects only the first.
  async getAuthState() {
    const { rows: [state] } = await pool.query("SELECT * FROM installation WHERE id=true");
    if (!state) throw new Error("Run database migrations before serving requests");
    const signupEnabled = state.bootstrap_user_id === null;
    const oidcEnabled = !!(state.oidc_enabled && state.oidc_secret_encrypted && state.oidc_issuer && state.oidc_client_id);
    const plugin = oidcEnabled ? genericOAuth({ config: [{
      providerId: "oidc",
      discoveryUrl: `${state.oidc_issuer}/.well-known/openid-configuration`,
      clientId: state.oidc_client_id,
      clientSecret: decryptSecret(state.oidc_secret_encrypted, "oidc-client-secret"),
      redirectURI: new URL("/api/auth/oauth2/callback/oidc", publicUrl()).toString(),
      scopes: ["openid", "profile", "email"],
      pkce: true,
      requireIdTokenVerification: true,
      disableProviderLogout: true,
      // Account identity is issuer + immutable subject, never email. Retaining
      // the issuer prevents a changed provider with coincident sub values from
      // taking over accounts belonging to the previously configured provider.
      accountSubject: ({ profile }) => {
        if (typeof profile.sub !== "string" || !profile.sub) throw new Error("OIDC subject required");
        return JSON.stringify([state.oidc_issuer, profile.sub]);
      },
      mapProfileToUser: (profile) => ({
        email: typeof profile.email === "string" ? profile.email.toLowerCase() : undefined,
        emailVerified: profile.email_verified === true,
        name: typeof profile.name === "string" ? profile.name : String(profile.email ?? "OIDC user"),
      }),
    }] }) : null;
    // Better Auth 1.7 moved generic OAuth onto core social routes. Retain the
    // architecture's callback URL, and route that URL through the core handler.
    const plugins = plugin ? [{ ...plugin, async init(ctx: Parameters<typeof plugin.init>[0]) {
      const result = await plugin.init(ctx);
      for (const provider of result.context.socialProviders) {
        if (provider.issuer !== state.oidc_issuer) throw new Error("OIDC discovery issuer mismatch");
        provider.callbackPath = "/oauth2/callback/oidc";
      }
      return result;
    } }] : [];
    return {
      revision: `community:${state.oidc_revision}:${signupEnabled}`,
      signupEnabled, githubEnabled: false, oidcEnabled,
      options: {
        emailAndPassword: { enabled: true, disableSignUp: !signupEnabled, minPasswordLength: 12, maxPasswordLength: 128 },
        socialProviders: {}, plugins,
      },
    };
  },
  async getOidcSettings() {
    const { rows: [state] } = await pool.query("SELECT oidc_enabled,oidc_issuer,oidc_client_id,oidc_secret_encrypted IS NOT NULL AS has_secret FROM installation WHERE id=true");
    return { enabled: state.oidc_enabled, issuer: state.oidc_issuer, clientId: state.oidc_client_id, hasClientSecret: state.has_secret };
  },
  async updateOidcSettings(body) {
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
    const issuer = body.issuer === "" && !body.enabled ? "" : validateIssuer(body.issuer);
    if (typeof body.clientId !== "string" || body.clientId.length > 1024 || (body.enabled && !body.clientId.trim())) throw new HttpError(400, "clientId is required");
    if (body.clientSecret !== undefined && (typeof body.clientSecret !== "string" || body.clientSecret.length > 8192)) throw new HttpError(400, "Invalid clientSecret");
    const clientId = body.clientId.trim();
    const clientSecret = typeof body.clientSecret === "string" && body.clientSecret.trim() ? body.clientSecret : null;
    const encrypted = clientSecret ? encryptSecret(clientSecret, "oidc-client-secret") : null;
    await transaction(async (client) => {
      const { rows: [old] } = await client.query("SELECT oidc_secret_encrypted FROM installation WHERE id=true FOR UPDATE");
      if (body.enabled && !encrypted && !old.oidc_secret_encrypted) throw new HttpError(400, "clientSecret is required to enable OIDC");
      await client.query(`UPDATE installation SET oidc_enabled=$1,oidc_issuer=$2,oidc_client_id=$3,
        oidc_secret_encrypted=COALESCE($4,oidc_secret_encrypted),oidc_revision=oidc_revision+1 WHERE id=true`,
      [body.enabled, issuer, clientId, encrypted]);
    });
  },
};
export default edition;
