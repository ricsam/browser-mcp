import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { pool } from "./db";

export type TokenKind = "connection" | "mcp";
/** What an MCP token may do: full control, or read (list tabs, read pages; see READ_SCOPE_TOOLS). */
export type TokenScope = "full" | "read";
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const hashSecret = (value: string): string => createHash("sha256").update(value).digest("hex");
// Read tokens have a prefix of their own: servers that know no scopes refuse it, so a read token
// can never be accepted as a full-control token (after an image rollback, for example).
const prefixOf = (kind: TokenKind, scope: TokenScope = "full") => kind === "connection" ? "br" : scope === "read" ? "mcpr" : "mcp";
export const newToken = (kind: TokenKind, scope: TokenScope = "full"): string => `${prefixOf(kind, scope)}_${randomBytes(32).toString("base64url")}`;

export async function authenticateToken(token: string, kind: TokenKind, browserId?: string): Promise<{ browserId: string; userId: string; tokenId: string; scope: TokenScope } | null> {
  const scope: TokenScope = kind === "mcp" && token.startsWith("mcpr_") ? "read" : "full";
  if (!new RegExp(`^${prefixOf(kind, scope)}_[A-Za-z0-9_-]{43}$`).test(token) || (browserId !== undefined && !uuidPattern.test(browserId))) return null;
  // The stored scope must match the prefix: a token is only ever minted with its scope's prefix.
  const result = await pool.query(`SELECT b.id AS "browserId", b.user_id AS "userId", t.id AS "tokenId", t.scope
    FROM browser_tokens t JOIN browsers b ON b.id=t.browser_id
    WHERE t.token_hash=$1 AND t.kind=$2 AND t.scope=$4 AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at > now()) AND ($3::uuid IS NULL OR b.id=$3)`,
  [hashSecret(token), kind, browserId ?? null, scope]);
  return result.rows[0] ?? null;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function publicUrl(): URL {
  const raw = process.env.PUBLIC_URL;
  if (!raw) throw new Error("PUBLIC_URL is required");
  const url = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("PUBLIC_URL must be an HTTPS origin (HTTP localhost allowed in development)");
  }
  return url;
}

export function requireSameOrigin(request: Request): void {
  // Origin is mandatory for session mutations, including sign-in/out and PUT.
  // Do not derive trust from Host, forwarded headers, or a caller's Referer.
  if (request.headers.get("origin") !== publicUrl().origin || request.headers.get("sec-fetch-site") === "cross-site") {
    throw new HttpError(403, "Same-origin request required");
  }
}

export async function readJson(request: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
  if (Number(request.headers.get("content-length")) > maxBytes) throw new HttpError(413, "Request body too large");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "JSON body required");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); throw new HttpError(413, "Request body too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new HttpError(400, "Invalid JSON object"); }
}

export function nameInput(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new HttpError(400, "Name must contain 1–100 characters without control characters");
  return value.trim();
}

function encryptionKey(): Buffer {
  const raw = process.env.SETTINGS_ENCRYPTION_KEY ?? "";
  // Accept common secret generators: openssl rand -hex 32 / -base64 32.
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : /^[A-Za-z0-9+/_-]{43}=?$/.test(raw) ? Buffer.from(raw, "base64") : Buffer.alloc(0);
  if (key.length !== 32) throw new Error("SETTINGS_ENCRYPTION_KEY must encode 32 random bytes (hex or base64)");
  return key;
}
export function encryptSecret(plaintext: string, purpose: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(purpose));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
}
export function decryptSecret(encrypted: string, purpose: string): string {
  const [version, iv, tag, ciphertext, extra] = encrypted.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext || extra !== undefined) throw new Error("Invalid encrypted credential");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}
export function verifyChallenge(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(verifier) || !/^[a-f0-9]{64}$/.test(challenge)) return false;
  return timingSafeEqual(Buffer.from(hashSecret(verifier), "hex"), Buffer.from(challenge, "hex"));
}

// A bounded process-local global limiter for proof-only routes. No untrusted
// X-Forwarded-For values are used; multiple replicas are intentionally unsupported.
const limits = new Map<string, { start: number; count: number }>();
export function rateLimit(bucket: string, maximum: number, windowMs = 60_000): void {
  const now = Date.now();
  let state = limits.get(bucket);
  if (!state || state.start + windowMs <= now) { state = { start: now, count: 0 }; limits.set(bucket, state); }
  if (++state.count > maximum) throw new HttpError(429, "Too many requests; try again later");
}

// Failed attempts per key (a signed-in user's mistyped codes, say), counted only when they fail:
// check failureLimited first, then recordFailure. Process-local and bounded, like rateLimit.
const failures = new Map<string, { start: number; count: number }>();
export function failureLimited(key: string, maximum: number, windowMs: number): boolean {
  const state = failures.get(key);
  return !!state && state.start + windowMs > Date.now() && state.count >= maximum;
}
export function recordFailure(key: string, windowMs: number): void {
  const now = Date.now();
  let state = failures.get(key);
  if (!state || state.start + windowMs <= now) { state = { start: now, count: 0 }; failures.delete(key); failures.set(key, state); }
  state.count++;
  if (failures.size > 10_000) {
    for (const [name, entry] of failures) if (entry.start + windowMs <= now) failures.delete(name);
    // Still full: forget the oldest windows first.
    for (const name of failures.keys()) { if (failures.size <= 10_000) break; failures.delete(name); }
  }
}
