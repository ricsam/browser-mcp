import type { PoolClient } from "pg";
import { pool, transaction } from "./db";
import { getAuthConfig, getEdition, getOidcSettings, getSessionUser, handleAuthRequest, updateOidcSettings } from "./auth";
import { decryptSecret, encryptSecret, hashSecret, HttpError, nameInput, newToken, publicUrl, rateLimit, readJson, requireSameOrigin, uuidPattern, verifyChallenge } from "./security";
import { pairingDecision, pairingPoll, pairingReview, pairingStart } from "./pairing";

export interface ApiRuntime {
  isConnected(browserId: string): boolean;
  disconnectBrowser(browserId: string): void;
  /** End only this MCP token's sessions, pending commands and live views; the runtime stays connected. */
  revokeMcpToken(browserId: string, tokenId: string): Promise<void>;
  /** What the connected native installation advertised (version skew is shown in the dashboard). */
  runtimeInfo?(browserId: string): { version: string; protocol: number; capabilities: ReadonlySet<string> } | undefined;
}
export interface Browser {
  id: string; name: string; createdAt: string; lastSeenAt: string | null; connected: boolean;
  installation: { version: string; protocol: number; capabilities: string[]; updateRequired: boolean } | null;
}
interface BrowserRow { id: string; name: string; created_at: Date; last_seen_at: Date | null }
const browserOutput = (row: BrowserRow, runtime: ApiRuntime): Browser => {
  const info = runtime.isConnected(row.id) ? runtime.runtimeInfo?.(row.id) : undefined;
  return {
    id: row.id, name: row.name, createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at?.toISOString() ?? null,
    connected: runtime.isConnected(row.id),
    installation: info ? { version: info.version, protocol: info.protocol, capabilities: [...info.capabilities].sort(), updateRequired: info.protocol !== 3 } : null,
  };
};
function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
}
const invalidId = (id: string) => { if (!uuidPattern.test(id)) throw new HttpError(404, "Not found"); };

async function ownedBrowser(client: Pick<PoolClient, "query">, browserId: string, userId: string, lock = false): Promise<BrowserRow> {
  invalidId(browserId);
  const { rows: [browser] } = await client.query(`SELECT * FROM browsers WHERE id=$1 AND user_id=$2${lock ? " FOR UPDATE" : ""}`, [browserId, userId]);
  if (!browser) throw new HttpError(404, "Browser not found");
  return browser;
}
async function createBrowser(client: PoolClient, userId: string, name: string) {
  const { rows: [browser] } = await client.query("INSERT INTO browsers(user_id,name) VALUES ($1,$2) RETURNING *", [userId, name]);
  const connectionToken = newToken("connection");
  await client.query("INSERT INTO browser_tokens(browser_id,kind,name,token_hash) VALUES ($1,'connection','Connection',$2)", [browser.id, hashSecret(connectionToken)]);
  return { browser: browser as BrowserRow, connectionToken };
}

async function deviceStart(request: Request): Promise<Response> {
  rateLimit("device-start", 100);
  const body = await readJson(request);
  const name = nameInput(body.name);
  if (typeof body.challenge !== "string" || !/^[a-f0-9]{64}$/.test(body.challenge)) throw new HttpError(400, "challenge must be SHA256(verifier) in lowercase hex");
  const code = await transaction(async (client) => {
    // Bounded cleanup per start, removes encrypted unconsumed credentials too.
    await client.query("DELETE FROM device_grants WHERE id IN (SELECT id FROM device_grants WHERE expires_at <= now() ORDER BY expires_at LIMIT 1000)");
    const { rows: [grant] } = await client.query("INSERT INTO device_grants(name,challenge) VALUES ($1,$2) RETURNING id", [name, body.challenge]);
    return grant.id as string;
  });
  return json({ deviceCode: code, verificationUrl: new URL(`/connect?code=${code}`, publicUrl()).toString(), expiresIn: 600, interval: 3 });
}
async function devicePoll(request: Request, runtime: ApiRuntime): Promise<Response> {
  rateLimit("device-poll", 1200);
  const body = await readJson(request);
  if (typeof body.deviceCode !== "string" || !uuidPattern.test(body.deviceCode) || typeof body.verifier !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.verifier)) throw new HttpError(400, "Invalid device proof");
  return transaction(async (client) => {
    const { rows: [grant] } = await client.query("SELECT *,expires_at<=now() AS expired FROM device_grants WHERE id=$1 FOR UPDATE", [body.deviceCode]);
    // Do not reveal status (or mark consumed) until possession is proven.
    if (!grant || !verifyChallenge(body.verifier as string, grant.challenge)) throw new HttpError(403, "Invalid device proof");
    if (grant.expired || grant.consumed_at) throw new HttpError(410, "Device request expired or consumed");
    if (!grant.approved_by) return json({ status: "pending" });
    const { rows: [browser] } = await client.query("SELECT * FROM browsers WHERE id=$1 AND user_id=$2", [grant.browser_id, grant.approved_by]);
    if (!browser || !grant.credential_encrypted) throw new HttpError(410, "Device request is no longer available");
    const connectionToken = decryptSecret(grant.credential_encrypted, `device:${grant.id}`);
    const active = await client.query("SELECT 1 FROM browser_tokens WHERE browser_id=$1 AND kind='connection' AND token_hash=$2 AND revoked_at IS NULL", [browser.id, hashSecret(connectionToken)]);
    if (!active.rowCount) throw new HttpError(410, "Device credential was revoked");
    await client.query("UPDATE device_grants SET consumed_at=now(),credential_encrypted=NULL WHERE id=$1", [grant.id]);
    return json({ status: "approved", browser: browserOutput(browser, runtime), connectionToken });
  });
}

async function route(request: Request, runtime: ApiRuntime): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const method = request.method;
  if (!path.startsWith("/api/")) return null;
  if (path.startsWith("/api/auth/")) return handleAuthRequest(request);
  // These routes deliberately ignore all cookies. JSON and proof, not a
  // browser session, authorize them. We do not emit credentialed CORS headers.
  if (path === "/api/device/start" && method === "POST") return deviceStart(request);
  if (path === "/api/device/poll" && method === "POST") return devicePoll(request, runtime);
  if (path === "/api/pairing/start" && method === "POST") return pairingStart(request);
  if (path === "/api/pairing/poll" && method === "POST") return pairingPoll(request);
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) requireSameOrigin(request);
  if (path === "/api/config" && method === "GET") return json(await getAuthConfig());
  const user = await getSessionUser(request);
  if (!user) throw new HttpError(401, "Authentication required");
  if (path === "/api/me" && method === "GET") return json({ user, edition: getEdition() });
  // Command-line sign-in: the browser's owner reviews a user code, then approves or denies it.
  if (path === "/api/pairing/review" && method === "POST") return pairingReview(request, user);
  if (path === "/api/pairing/decision" && method === "POST") return pairingDecision(request, user);
  if (path === "/api/admin/oidc") {
    if (getEdition() !== "community") throw new HttpError(404, "Not found");
    if (user.role !== "admin") throw new HttpError(403, "Administrator access required");
    if (method === "GET") return json(await getOidcSettings());
    if (method === "PUT") { await updateOidcSettings(await readJson(request)); return json({ ok: true }); }
  }
  if (path === "/api/browsers") {
    if (method === "GET") {
      const { rows } = await pool.query("SELECT * FROM browsers WHERE user_id=$1 ORDER BY created_at,id", [user.id]);
      return json({ browsers: rows.map((row) => browserOutput(row, runtime)) });
    }
    if (method === "POST") {
      const name = nameInput((await readJson(request)).name);
      const created = await transaction((client) => createBrowser(client, user.id, name));
      return json({ browser: browserOutput(created.browser, runtime), connectionToken: created.connectionToken }, 201);
    }
  }
  const deviceMatch = /^\/api\/device\/([^/]+)(\/approve)?$/.exec(path);
  if (deviceMatch) {
    const id = deviceMatch[1]!;
    invalidId(id);
    if (method === "GET" && !deviceMatch[2]) {
      const { rows: [grant] } = await pool.query("SELECT *,expires_at<=now() AS expired FROM device_grants WHERE id=$1", [id]);
      if (!grant) throw new HttpError(404, "Device request not found");
      if (grant.approved_by && grant.approved_by !== user.id) throw new HttpError(404, "Device request not found");
      if (grant.expired || grant.consumed_at) throw new HttpError(410, "Device request expired or consumed");
      return json({ name: grant.name, expiresAt: grant.expires_at.toISOString(), status: grant.approved_by ? "approved" : "pending" });
    }
    if (method === "POST" && deviceMatch[2]) {
      await transaction(async (client) => {
        const { rows: [grant] } = await client.query("SELECT *,expires_at<=now() AS expired FROM device_grants WHERE id=$1 FOR UPDATE", [id]);
        if (!grant) throw new HttpError(404, "Device request not found");
        if (grant.approved_by && grant.approved_by !== user.id) throw new HttpError(404, "Device request not found");
        if (grant.expired || grant.consumed_at) throw new HttpError(410, "Device request expired or consumed");
        if (grant.approved_by) return; // Repeat approval must never mint again.
        const created = await createBrowser(client, user.id, grant.name);
        const encrypted = encryptSecret(created.connectionToken, `device:${id}`);
        await client.query("UPDATE device_grants SET approved_by=$1,browser_id=$2,credential_encrypted=$3 WHERE id=$4", [user.id, created.browser.id, encrypted, id]);
      });
      return json({ ok: true });
    }
  }
  const match = /^\/api\/browsers\/([^/]+)(?:\/(connection-token|tokens|audit)(?:\/([^/]+))?)?$/.exec(path);
  if (!match) return null;
  const id = match[1]!;
  const resource = match[2];
  const tokenId = match[3];
  const browser = await ownedBrowser(pool, id, user.id);
  if (!resource) {
    if (method === "PATCH") {
      const name = nameInput((await readJson(request)).name);
      const { rows: [updated] } = await pool.query("UPDATE browsers SET name=$1 WHERE id=$2 AND user_id=$3 RETURNING *", [name, id, user.id]);
      if (!updated) throw new HttpError(404, "Browser not found");
      return json({ browser: browserOutput(updated, runtime) });
    }
    if (method === "DELETE") {
      await pool.query("DELETE FROM browsers WHERE id=$1 AND user_id=$2", [id, user.id]);
      runtime.disconnectBrowser(id);
      return json({ ok: true });
    }
  }
  if (resource === "connection-token" && !tokenId && method === "POST") {
    const connectionToken = newToken("connection");
    await transaction(async (client) => {
      await ownedBrowser(client, id, user.id, true);
      await client.query("UPDATE browser_tokens SET revoked_at=now() WHERE browser_id=$1 AND kind='connection' AND revoked_at IS NULL", [id]);
      await client.query("INSERT INTO browser_tokens(browser_id,kind,name,token_hash) VALUES ($1,'connection','Connection',$2)", [id, hashSecret(connectionToken)]);
      await client.query("UPDATE device_grants SET credential_encrypted=NULL WHERE browser_id=$1", [id]);
    });
    runtime.disconnectBrowser(id);
    return json({ connectionToken });
  }
  if (resource === "tokens") {
    if (method === "GET" && !tokenId) {
      const { rows } = await pool.query(`SELECT id,name,scope,created_at AS "createdAt",expires_at AS "expiresAt",revoked_at AS "revokedAt"
        FROM browser_tokens WHERE browser_id=$1 AND kind='mcp' ORDER BY created_at DESC,id`, [id]);
      return json({ tokens: rows });
    }
    if (method === "POST" && !tokenId) {
      const body = await readJson(request);
      const name = nameInput(body.name);
      if (typeof body.expiresInDays !== "number" || !Number.isInteger(body.expiresInDays) || body.expiresInDays < 1 || body.expiresInDays > 365) throw new HttpError(400, "expiresInDays must be an integer between 1 and 365");
      const token = newToken("mcp");
      const tokenRow = await transaction(async (client) => {
        await ownedBrowser(client, id, user.id, true);
        const { rows: [row] } = await client.query(`INSERT INTO browser_tokens(browser_id,kind,name,token_hash,expires_at)
          VALUES ($1,'mcp',$2,$3,now()+$4*interval '1 day') RETURNING id`, [id, name, hashSecret(token), body.expiresInDays]);
        return row;
      });
      return json({ token, id: tokenRow.id, mcpUrl: new URL(`/b/${id}/mcp`, publicUrl()).toString() }, 201);
    }
    if (method === "DELETE" && tokenId) {
      invalidId(tokenId);
      const result = await pool.query("UPDATE browser_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND browser_id=$2 AND kind='mcp'", [tokenId, id]);
      if (!result.rowCount) throw new HttpError(404, "Token not found");
      // Revocation is client-scoped: end this token's sessions and fail its pending
      // commands, without disconnecting the runtime or touching other tokens' work.
      await runtime.revokeMcpToken(id, tokenId);
      return json({ ok: true });
    }
  }
  if (resource === "audit" && !tokenId && method === "GET") {
    const { rows } = await pool.query('SELECT id,tool,status,created_at AS "createdAt" FROM audit_events WHERE browser_id=$1 ORDER BY created_at DESC,id LIMIT 100', [browser.id]);
    return json({ events: rows });
  }
  return null;
}

export async function handleApi(request: Request, runtime: ApiRuntime): Promise<Response | null> {
  try {
    const response = await route(request, runtime);
    if (response) {
      response.headers.set("cache-control", "no-store");
      response.headers.set("referrer-policy", "no-referrer");
      response.headers.set("x-content-type-options", "nosniff");
      // Better Auth keeps its standard fields; also honor the API's error shape.
      if (response.status >= 400) {
        const parsed = await response.clone().json().catch(() => null);
        const body: Record<string, unknown> = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
        if (typeof body.error !== "string") {
          const fallback = response.status === 429 ? "Too many requests; try again later" : "Authentication failed";
          response.headers.set("content-type", "application/json");
          response.headers.delete("content-length");
          return new Response(JSON.stringify({ ...body, error: typeof body.message === "string" ? body.message : fallback }), { status: response.status, headers: response.headers });
        }
      }
    }
    return response;
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    // Fail closed without leaking SQL, OAuth credentials, device proofs or tokens.
    console.error("API request failed");
    return json({ error: "Internal server error" }, 500);
  }
}
