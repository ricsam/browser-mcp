import { randomInt } from "node:crypto";
import { pool, transaction } from "./db";
import type { SessionUser } from "./auth";
import { HttpError, failureLimited, hashSecret, nameInput, newToken, publicUrl, rateLimit, readJson, recordFailure, uuidPattern, verifyChallenge, type TokenScope } from "./security";

/**
 * Command-line sign-in by browser approval (headless device pairing).
 *
 * A client that has a browser's MCP URL starts a request for an MCP token of that browser with
 * the SHA-256 of a 256-bit verifier only it knows, and shows its user the approval URL and a
 * short user code. The browser's owner enters the code in the dashboard, sees the browser, the
 * client's name, the scope and the token's expiry, and approves or denies. The client polls with
 * the verifier and, once approved, receives the token, minted at that moment and only once.
 *
 * The user code is never a credential: only the browser's owner can look it up, and only the
 * verifier redeems an approval. Nothing secret travels in a URL, and the server stores only
 * hashes. Requests expire after REQUEST_TTL_SECONDS.
 */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_PATTERN = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const REQUEST_TTL_SECONDS = 600;
/** Seconds between polls the client is told to keep; polls closer than MIN_POLL_GAP_MS apart are refused (slow_down). */
const POLL_INTERVAL_SECONDS = 3;
const MIN_POLL_GAP_MS = 2_000;
/** Open requests per browser: anyone with a browser's MCP URL can start one, so their number is bounded. */
const MAX_PENDING_PER_BROWSER = 10;
/** Codes an owner may enter that match no request of theirs, per 15 minutes (and on the whole server). */
const REVIEW_FAILURES_PER_USER = 10;
const REVIEW_FAILURES_GLOBAL = 300;
const REVIEW_WINDOW_MS = 15 * 60_000;
export const DEFAULT_TOKEN_DAYS = 30;

type PairingRow = {
  id: string; browser_id: string; user_code: string; challenge: string; client_name: string; scope: TokenScope;
  token_expires_at: Date; state: "pending" | "approved" | "denied" | "redeemed"; decided_by: string | null;
  last_poll_at: Date | null; created_at: Date; expires_at: Date; expired: boolean;
};

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
}
/** An error the client can act on: error for people, code for programs (RFC 8628 names where one fits). */
const refusal = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => json({ error, code, ...extra }, status);

function userCode(): string {
  const block = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  return `${block()}-${block()}`;
}
/** A code as people type it: any case, with or without the hyphen or spaces. */
export function normalizeUserCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32) return null;
  const compact = value.toUpperCase().replace(/[\s-]/g, "");
  const code = `${compact.slice(0, 4)}-${compact.slice(4)}`;
  return CODE_PATTERN.test(code) ? code : null;
}
const scopeInput = (value: unknown): TokenScope => {
  if (value === undefined) return "read";
  if (value !== "read" && value !== "full") throw new HttpError(400, "scope must be \"read\" or \"full\"");
  return value;
};
const remainingSeconds = (row: PairingRow) => Math.max(0, Math.ceil((row.expires_at.getTime() - Date.now()) / 1000));
const audit = (browserId: string, status: string) =>
  pool.query("INSERT INTO audit_events(browser_id,tool,status) VALUES ($1,'cli_sign_in',$2)", [browserId, status]).catch(() => console.error("Could not record sign-in audit metadata"));

/** POST /api/pairing/start {browserId, clientName, scope?, expiresInDays?, challenge}: public, JSON only, no cookies. */
export async function pairingStart(request: Request): Promise<Response> {
  rateLimit("pairing-start", 60);
  const body = await readJson(request, 4096);
  if (typeof body.browserId !== "string" || !uuidPattern.test(body.browserId)) throw new HttpError(400, "browserId must be the browser ID of the MCP URL (/b/<browser-id>/mcp)");
  const browserId = body.browserId.toLowerCase();
  const clientName = nameInput(body.clientName);
  const scope = scopeInput(body.scope);
  const days = body.expiresInDays ?? DEFAULT_TOKEN_DAYS;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, "expiresInDays must be an integer between 1 and 365");
  if (typeof body.challenge !== "string" || !/^[a-f0-9]{64}$/.test(body.challenge)) throw new HttpError(400, "challenge must be SHA256(verifier) in lowercase hex");
  const challenge = body.challenge;
  const created = await transaction(async (client) => {
    await client.query("DELETE FROM mcp_pairings WHERE id IN (SELECT id FROM mcp_pairings WHERE expires_at <= now() - interval '1 hour' ORDER BY expires_at LIMIT 1000)");
    const { rows: [browser] } = await client.query("SELECT id FROM browsers WHERE id=$1 FOR NO KEY UPDATE", [browserId]);
    if (!browser) return null;
    const { rows: [open] } = await client.query("SELECT count(*)::int AS count FROM mcp_pairings WHERE browser_id=$1 AND state='pending' AND expires_at > now()", [browserId]);
    if (open.count >= MAX_PENDING_PER_BROWSER) throw new HttpError(429, "Too many sign-in requests for this browser are waiting for approval; try again in a few minutes");
    for (let attempt = 0; attempt < 5; attempt++) {
      const { rows: [row] } = await client.query(`INSERT INTO mcp_pairings(browser_id,user_code,challenge,client_name,scope,token_expires_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,now() + $6 * interval '1 day',now() + $7 * interval '1 second')
        ON CONFLICT (user_code) WHERE state IN ('pending','approved') DO NOTHING
        RETURNING id,user_code,token_expires_at`, [browserId, userCode(), challenge, clientName, scope, days, REQUEST_TTL_SECONDS]);
      if (row) return row as { id: string; user_code: string; token_expires_at: Date };
    }
    throw new Error("Could not allocate a user code");
  });
  if (!created) return refusal(404, "browser_not_found", "No browser with this ID on this server. Check the MCP URL: it is the one the dashboard shows for the browser.");
  return json({
    pairingId: created.id, userCode: created.user_code,
    // The code is never part of the URL: the owner types it, so a shared link cannot approve anything.
    verificationUrl: new URL("/pair", publicUrl()).toString(),
    expiresIn: REQUEST_TTL_SECONDS, interval: POLL_INTERVAL_SECONDS,
    scope, tokenExpiresAt: created.token_expires_at.toISOString(),
  }, 201);
}

/** POST /api/pairing/poll {pairingId, verifier}: public, JSON only, no cookies. */
export async function pairingPoll(request: Request): Promise<Response> {
  rateLimit("pairing-poll", 1200);
  const body = await readJson(request, 4096);
  if (typeof body.pairingId !== "string" || !uuidPattern.test(body.pairingId) || typeof body.verifier !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.verifier)) throw new HttpError(400, "Invalid sign-in proof");
  const { pairingId, verifier } = body as { pairingId: string; verifier: string };
  let redeemed: string | undefined;
  const response = await transaction(async (client) => {
    const { rows: [row] } = await client.query<PairingRow>("SELECT *,expires_at <= now() AS expired FROM mcp_pairings WHERE id=$1 FOR UPDATE", [pairingId]);
    // Reveal nothing about a request, and change nothing, until possession of the verifier is proven.
    if (!row || !verifyChallenge(verifier, row.challenge)) return refusal(403, "invalid_proof", "Invalid sign-in proof: no request with this ID was started with this verifier.");
    if (row.state === "redeemed") return refusal(410, "already_redeemed", "This sign-in was already completed: its token is issued only once. Start a new sign-in.");
    if (row.expired) return refusal(410, "expired_token", "The sign-in request expired before it was approved and redeemed. Start a new sign-in.");
    if (row.state === "denied") return refusal(403, "access_denied", "The browser's owner denied this sign-in. No token was issued.");
    if (row.state === "pending") {
      if (row.last_poll_at && Date.now() - row.last_poll_at.getTime() < MIN_POLL_GAP_MS)
        return refusal(429, "slow_down", `Poll at most every ${POLL_INTERVAL_SECONDS} seconds.`, { interval: POLL_INTERVAL_SECONDS + 5 });
      await client.query("UPDATE mcp_pairings SET last_poll_at=now() WHERE id=$1", [row.id]);
      return json({ status: "pending", expiresIn: remainingSeconds(row) }, 202);
    }
    // Approved: the approver must still own the browser. Mint the token now, once, and consume the request.
    const { rows: [browser] } = await client.query("SELECT id,name FROM browsers WHERE id=$1 AND user_id=$2", [row.browser_id, row.decided_by]);
    if (!browser) return refusal(410, "expired_token", "The browser of this sign-in no longer exists. No token was issued.");
    const token = newToken("mcp", row.scope);
    const { rows: [minted] } = await client.query(`INSERT INTO browser_tokens(browser_id,kind,name,token_hash,expires_at,scope)
      VALUES ($1,'mcp',$2,$3,$4,$5) RETURNING id,expires_at`, [browser.id, row.client_name, hashSecret(token), row.token_expires_at, row.scope]);
    await client.query("UPDATE mcp_pairings SET state='redeemed',token_id=$2,last_poll_at=now() WHERE id=$1", [row.id, minted.id]);
    redeemed = browser.id;
    return json({
      status: "approved", token, tokenId: minted.id, scope: row.scope, expiresAt: minted.expires_at.toISOString(),
      browser: { id: browser.id, name: browser.name }, mcpUrl: new URL(`/b/${browser.id}/mcp`, publicUrl()).toString(),
    });
  });
  if (redeemed) void audit(redeemed, "redeemed");
  return response;
}

/** POST /api/pairing/review {userCode}: the signed-in owner looks up a request for one of their browsers. */
export async function pairingReview(request: Request, user: SessionUser): Promise<Response> {
  const limited = failureLimited(`pairing-review:${user.id}`, REVIEW_FAILURES_PER_USER, REVIEW_WINDOW_MS) || failureLimited("pairing-review", REVIEW_FAILURES_GLOBAL, REVIEW_WINDOW_MS);
  if (limited) return refusal(429, "too_many_attempts", "Too many codes matched no sign-in request. Wait 15 minutes, then enter the code exactly as the terminal shows it.");
  const body = await readJson(request, 4096);
  const code = normalizeUserCode(body.userCode);
  const { rows: [row] } = code ? await pool.query<PairingRow & { browser_name: string }>(`SELECT p.*,b.name AS browser_name FROM mcp_pairings p JOIN browsers b ON b.id=p.browser_id
    WHERE p.user_code=$1 AND p.state='pending' AND p.expires_at > now() AND b.user_id=$2`, [code, user.id]) : { rows: [] };
  // A code of another owner's browser is not found either: only a browser's owner can review its requests.
  if (!row) {
    recordFailure(`pairing-review:${user.id}`, REVIEW_WINDOW_MS);
    recordFailure("pairing-review", REVIEW_WINDOW_MS);
    return refusal(404, "not_found", "No waiting sign-in request for one of your browsers has this code. Check the code in the terminal; codes expire after 10 minutes.");
  }
  return json({
    id: row.id, userCode: row.user_code, browser: { id: row.browser_id, name: row.browser_name },
    clientName: row.client_name, scope: row.scope, tokenExpiresAt: row.token_expires_at.toISOString(),
    expiresAt: row.expires_at.toISOString(), requestedAt: row.created_at.toISOString(),
  });
}

/** POST /api/pairing/decision {id, userCode, approve}: the owner approves or denies a request they reviewed. */
export async function pairingDecision(request: Request, user: SessionUser): Promise<Response> {
  const body = await readJson(request, 4096);
  const code = normalizeUserCode(body.userCode);
  if (typeof body.id !== "string" || !uuidPattern.test(body.id) || !code || typeof body.approve !== "boolean") throw new HttpError(400, "id, userCode and approve are required");
  const approve = body.approve;
  let decided: string | undefined;
  const response = await transaction(async (client) => {
    const { rows: [row] } = await client.query<PairingRow>(`SELECT p.*,p.expires_at <= now() AS expired FROM mcp_pairings p JOIN browsers b ON b.id=p.browser_id
      WHERE p.id=$1 AND p.user_code=$2 AND b.user_id=$3 FOR UPDATE OF p`, [body.id, code, user.id]);
    if (!row) return refusal(404, "not_found", "This sign-in request was not found.");
    if (row.state !== "pending") return refusal(409, "already_decided", `This sign-in request was already ${row.state === "denied" ? "denied" : "approved"}.`);
    if (row.expired) return refusal(410, "expired_token", "This sign-in request expired. Start a new sign-in from the terminal.");
    await client.query("UPDATE mcp_pairings SET state=$2,decided_by=$3,decided_at=now() WHERE id=$1", [row.id, approve ? "approved" : "denied", user.id]);
    decided = row.browser_id;
    return json({ status: approve ? "approved" : "denied" });
  });
  if (decided) void audit(decided, approve ? "approved" : "denied");
  return response;
}

/** Bounded retention: requests are kept an hour past expiry, so late polls still learn what happened. */
export async function cleanupPairings(limit = 1000): Promise<void> {
  await pool.query("DELETE FROM mcp_pairings WHERE id IN (SELECT id FROM mcp_pairings WHERE expires_at <= now() - interval '1 hour' ORDER BY expires_at LIMIT $1)", [limit]);
}
