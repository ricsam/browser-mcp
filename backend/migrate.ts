import { pool, transaction } from "./db";

// Native-only fresh bootstrap. Deliberately refuses the old test schema: resetting
// application state is a separate, operator-reviewed release operation, never startup.
// Better Auth retains its quoted model names and edition-specific auth semantics.
const migrations = [{ version: 3, sql: `
CREATE TABLE "user" (
  id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false, image text,
  "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(),
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user'))
);
CREATE UNIQUE INDEX user_email_lower_unique ON "user" (lower(email));
CREATE TABLE "session" (
  id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text, "userAgent" text, "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);
CREATE INDEX session_user_idx ON "session" ("userId");
CREATE TABLE account (
  id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "accessToken" text, "refreshToken" text, "idToken" text,
  "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz,
  scope text, password text, "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("providerId", "accountId")
);
CREATE INDEX account_user_idx ON account ("userId");
CREATE TABLE verification (
  id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL,
  "expiresAt" timestamptz NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_identifier_idx ON verification(identifier);
CREATE TABLE installation (
  id boolean PRIMARY KEY DEFAULT true CHECK (id), bootstrap_user_id text,
  oidc_enabled boolean NOT NULL DEFAULT false, oidc_issuer text NOT NULL DEFAULT '',
  oidc_client_id text NOT NULL DEFAULT '', oidc_secret_encrypted text,
  oidc_revision integer NOT NULL DEFAULT 0
);
INSERT INTO installation(id) VALUES (true);
-- The persistent singleton records bootstrap completion even if an operator
-- deletes the first user. Row locking makes the first-admin election atomic.
CREATE FUNCTION elect_bootstrap_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role = 'admin' THEN
    UPDATE installation SET bootstrap_user_id = NEW.id WHERE id AND bootstrap_user_id IS NULL;
    IF NOT FOUND THEN NEW.role := 'user'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER elect_bootstrap_admin BEFORE INSERT ON "user" FOR EACH ROW EXECUTE FUNCTION elect_bootstrap_admin();
-- Defense in depth against concurrent password signups (and accidental future
-- set-password endpoints). Better Auth inserts user+account in a transaction.
CREATE FUNCTION enforce_bootstrap_credential() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."providerId" = 'credential' AND NOT EXISTS (
    SELECT 1 FROM installation WHERE id AND bootstrap_user_id = NEW."userId"
  ) THEN RAISE EXCEPTION 'Password registration is closed' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER enforce_bootstrap_credential BEFORE INSERT OR UPDATE ON account FOR EACH ROW EXECUTE FUNCTION enforce_bootstrap_credential();
CREATE TABLE browsers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100), created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz
);
CREATE INDEX browsers_user_idx ON browsers(user_id);
CREATE TABLE browser_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('connection','mcp')), name text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz, revoked_at timestamptz
);
CREATE INDEX browser_tokens_browser_idx ON browser_tokens(browser_id);
CREATE UNIQUE INDEX one_connection_token ON browser_tokens(browser_id) WHERE kind = 'connection' AND revoked_at IS NULL;
CREATE TABLE device_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  challenge text NOT NULL CHECK (challenge ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  approved_by text REFERENCES "user"(id) ON DELETE CASCADE,
  browser_id uuid REFERENCES browsers(id) ON DELETE CASCADE,
  credential_encrypted text, consumed_at timestamptz,
  CHECK ((approved_by IS NULL) = (browser_id IS NULL))
);
CREATE INDEX device_grants_expiry_idx ON device_grants(expires_at);
CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  tool text NOT NULL CHECK (length(tool) <= 100), status text NOT NULL CHECK (length(status) <= 40),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_browser_time_idx ON audit_events(browser_id, created_at DESC);
-- Exactly-once admission (dev.r5d/idempotency): one row per (browser, MCP
-- credential, idempotency key). request_hash binds the key to one tool call.
-- result is a bounded compact CallToolResult; full_result keeps the complete
-- result briefly for reconciliation and is cleared by the cleanup job.
CREATE TABLE mcp_receipts (
  browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  token_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 256),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  tool text NOT NULL CHECK (length(tool) <= 100),
  session_key text NOT NULL CHECK (length(session_key) <= 200),
  state text NOT NULL CHECK (state IN ('running','completed','rejected','unknown')),
  outcome text CHECK (outcome IN ('completed','rejected_before_admission','unknown')),
  result jsonb,
  full_result jsonb,
  boot_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (browser_id, token_id, idempotency_key)
);
CREATE INDEX mcp_receipts_created_idx ON mcp_receipts(created_at);
CREATE INDEX mcp_receipts_full_idx ON mcp_receipts(completed_at) WHERE full_result IS NOT NULL;
CREATE INDEX mcp_receipts_running_idx ON mcp_receipts(boot_id) WHERE state = 'running';
-- Agent sessions are credential-bound: t:<token id>[:h:<host handle>].
CREATE TABLE mcp_sessions (
  browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  session_key text NOT NULL CHECK (length(session_key) <= 200),
  token_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('session_end','idle')),
  PRIMARY KEY (browser_id, session_key)
);
CREATE INDEX mcp_sessions_idle_idx ON mcp_sessions(last_seen_at) WHERE ended_at IS NULL;
-- Public tab ids map opaque runtime tabs within one native browser instance.
CREATE TABLE browser_tabs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  instance_id text NOT NULL CHECK (length(instance_id) <= 100),
  runtime_tab_id text NOT NULL CHECK (runtime_tab_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  owner_session text CHECK (length(owner_session) <= 200),
  retention text NOT NULL DEFAULT 'user' CHECK (retention IN ('user','temporary','retained')),
  viewport jsonb,
  lock_session text CHECK (length(lock_session) <= 200),
  lock_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE UNIQUE INDEX browser_tabs_open_unique ON browser_tabs(browser_id, instance_id, runtime_tab_id) WHERE closed_at IS NULL;
CREATE INDEX browser_tabs_browser_idx ON browser_tabs(browser_id) WHERE closed_at IS NULL;
CREATE INDEX browser_tabs_closed_idx ON browser_tabs(closed_at) WHERE closed_at IS NOT NULL;
` }, { version: 4, sql: `
-- MCP token scopes: full control, or read (list tabs, read pages). Existing tokens keep full control.
ALTER TABLE browser_tokens ADD COLUMN scope text NOT NULL DEFAULT 'full' CHECK (scope IN ('full','read'));
ALTER TABLE browser_tokens ADD CONSTRAINT browser_tokens_scope_kind CHECK (kind = 'mcp' OR scope = 'full');
-- Command-line sign-in by browser approval: a client asks for an MCP token for one browser,
-- the browser's owner approves or denies its user code in the dashboard, and the client
-- redeems the approval once with the verifier whose SHA-256 is challenge. The token is
-- minted at redemption; only its hash is stored, in browser_tokens.
CREATE TABLE mcp_pairings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  browser_id uuid NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
  user_code text NOT NULL CHECK (user_code ~ '^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
  challenge text NOT NULL CHECK (challenge ~ '^[a-f0-9]{64}$'),
  client_name text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 100),
  scope text NOT NULL CHECK (scope IN ('full','read')),
  token_expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','denied','redeemed')),
  decided_by text REFERENCES "user"(id) ON DELETE CASCADE,
  decided_at timestamptz,
  token_id uuid REFERENCES browser_tokens(id) ON DELETE SET NULL,
  last_poll_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  CHECK ((state = 'pending') = (decided_by IS NULL)),
  CHECK (token_expires_at > expires_at)
);
CREATE UNIQUE INDEX mcp_pairings_open_code ON mcp_pairings(user_code) WHERE state IN ('pending','approved');
CREATE INDEX mcp_pairings_browser_idx ON mcp_pairings(browser_id) WHERE state = 'pending';
CREATE INDEX mcp_pairings_expiry_idx ON mcp_pairings(expires_at);
` }];

export async function migrate(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(731924611)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const previous = await client.query('SELECT version FROM schema_migrations');
    const applied = previous.rows.map(row => row.version as number);
    const latest = Math.max(...migrations.map(migration => migration.version));
    // Versions below 3 are the retired test schema, which is never migrated.
    if (applied.some(version => version < 3) || (applied.length && !applied.includes(3))) throw new Error('Native schema requires an explicit scoped application reset; no legacy migration is supported');
    if (applied.some(version => version > latest)) throw new Error(`The database schema is newer than this server (version ${Math.max(...applied)}, this server knows up to ${latest}); run a server release that knows it`);
    for (const migration of migrations) {
      const existing = await client.query("SELECT 1 FROM schema_migrations WHERE version=$1", [migration.version]);
      if (existing.rowCount) continue;
      await client.query(migration.sql);
      await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [migration.version]);
    }
  });
}

if (import.meta.main) {
  try { await migrate(); console.info("Database migrations complete"); }
  catch { console.error("Database migration failed"); process.exitCode = 1; }
  finally { await pool.end(); }
}
