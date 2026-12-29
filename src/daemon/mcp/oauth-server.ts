/**
 * An OAuth 2.1 front door for `/mcp/control` (docs/mcp-control.md, "Connect
 * Claude as a connector"), so a claude.ai custom connector (the Claude apps,
 * Claude Duet) can sign in to the daemon.
 *
 * - Discovery: RFC 9728 protected-resource metadata and RFC 8414
 *   authorization-server metadata, from `mcpControl.oauth.publicUrl`.
 * - Registration (RFC 7591): public clients only, and only redirect URIs on
 *   the allowlist (claude.ai's callback, loopback, `oauth.redirectUris`).
 * - Sign-in: authorization code with PKCE S256, required. The sign-in page
 *   shows a pairing code; the OWNER types it into a signed-in surface
 *   (`mcp.connections.approve`: the CLI, the web UI), choosing whether the
 *   connection may start autonomous sessions. The code is shown on that page
 *   only, never in a list, so approving proves the owner is looking at the
 *   page their own sign-in opened.
 * - Tokens: opaque, stored as sha256 only; short-lived access tokens and
 *   rotating refresh tokens, a refresh token used twice revoking the grant.
 *   An access token verifies to the approving owner as a DELEGATED principal
 *   (delegation depth 1) with the grant's scopes, and is accepted at
 *   `/mcp/control` only (`ControlTokenVerifier`), never at the WebSocket.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import { SCOPES, type Scope } from "../../protocol/scopes.js";
import type { AuthContext } from "../../protocol/types.js";
import type { TokenVerifier } from "../verifier.js";
import { CONTROL_MCP_PATH } from "./control-path.js";

export const OAUTH_PATHS = {
  resourceMetadata: "/.well-known/oauth-protected-resource",
  serverMetadata: "/.well-known/oauth-authorization-server",
  register: "/mcp/oauth/register",
  authorize: "/mcp/oauth/authorize",
  wait: "/mcp/oauth/authorize/wait",
  token: "/mcp/oauth/token",
} as const;

/** Access tokens start with this, so the control endpoint routes them here and no other verifier ever sees one. */
export const ACCESS_TOKEN_PREFIX = "codeoid_oat_";
const REFRESH_TOKEN_PREFIX = "codeoid_ort_";

/** claude.ai's connector callback (Anthropic's custom-connector guide), and its claude.com twin. */
export const CLAUDE_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"] as const;

/** What every connection may do: read and drive sessions. */
export const OPERATE_SCOPES: readonly Scope[] = [
  SCOPES.SESSION_LIST,
  SCOPES.SESSION_WATCH,
  SCOPES.SESSION_CREATE,
  SCOPES.SESSION_SEND,
  SCOPES.SESSION_INTERRUPT,
];
/** Added for a connection approved with autonomy: it may put a session it starts in autonomous mode (sandboxed). */
export const AUTONOMOUS_SCOPES: readonly Scope[] = [SCOPES.SESSION_APPROVE];

const UNSANDBOXED_NEEDS_AUTONOMY = "allowing sessions without a sandbox goes with autonomy: approve the connection with autonomous sessions too";

const PAIRING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const MAX_PENDING = 50;
/** Sign-ins waiting from one address at once (behind a proxy, see `clientIpHeader`). */
const MAX_PENDING_PER_IP = 3;
const MAX_CLIENTS = 200;
/** A registered client no live connection uses is forgotten after this. */
const UNUSED_CLIENT_TTL_MS = 60 * 60_000;
/** An approved grant whose sign-in never came back for its tokens is dropped after this. */
const UNCLAIMED_GRANT_TTL_MS = PAIRING_TTL_MS + 5 * 60_000;
/** Wrong codes an owner may type in a window before approving is paused. */
const MAX_WRONG_CODES = 10;
const WRONG_CODE_WINDOW_MS = 10 * 60_000;
/** A refresh token presented again this soon after its first use is a client retry, refused without ending the connection. */
const REFRESH_RETRY_GRACE_MS = 10_000;
const MAX_RATE_KEYS = 10_000;
/** A client whose connection ended this recently keeps its registration. */
const RECENT_GRANT_KEEP_MS = 30 * 86_400_000;
const PAIRING_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export interface McpOAuthConfig {
  publicUrl: string;
  redirectUris: string[];
  accessTokenMinutes: number;
  refreshTokenDays: number;
  /** A connection ends this long after its approval, refreshed or not. */
  grantDays: number;
}

/** A sign-in waiting on its owner. Its code is not here: it is shown only on the sign-in page. */
export interface PendingPairing {
  clientId: string;
  clientName: string;
  redirectHost: string;
  createdAt: number;
  expiresAt: number;
}

/** An approved connection, as the owner sees it. */
export interface McpGrant {
  id: string;
  clientId: string;
  clientName: string;
  scopes: Scope[];
  autonomous: boolean;
  /** Sessions it makes may use the git remotes the owner connected (docs/git-gateway-design.md). */
  git: boolean;
  /** It may prompt the owner's autonomous sessions that no enforced sandbox holds. */
  unsandboxed: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

/** What an owner allows a connection besides operating their sessions: each off unless they said so. */
export interface GrantPermissions {
  autonomous: boolean;
  git?: boolean;
  unsandboxed?: boolean;
}

interface Pairing extends PendingPairing {
  id: string;
  code: string;
  ip: string;
  browserKey: string;
  redirectUri: string;
  challenge: string;
  state: string | null;
  status: "pending" | "approved" | "denied" | "consumed";
  grantId?: string;
}

interface AuthCode {
  grantId: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

interface GrantRow {
  id: string;
  account_id: string;
  project_id: string;
  owner_sub: string;
  client_id: string;
  client_name: string;
  scopes: string;
  autonomous: number;
  git: number;
  unsandboxed: number;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const token = (prefix: string): string => `${prefix}${randomBytes(32).toString("base64url")}`;
const sameString = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A redirect URI a client may register: claude.ai's callback, a loopback one, or one the owner configured. */
export function allowedRedirectUri(uri: string, extra: readonly string[]): boolean {
  if ((CLAUDE_CALLBACKS as readonly string[]).includes(uri) || extra.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && !u.username && !u.password && !u.hash;
}

/** Owner-scoped persistence: clients, grants, tokens (hashes only). */
export class McpOAuthStore {
  #db: Database;
  constructor(db: Database) {
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id      TEXT PRIMARY KEY,
        client_name    TEXT NOT NULL,
        redirect_uris  TEXT NOT NULL,
        created_at     INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_oauth_grants (
        id             TEXT PRIMARY KEY,
        account_id     TEXT NOT NULL,
        project_id     TEXT NOT NULL,
        owner_sub      TEXT NOT NULL,
        client_id      TEXT NOT NULL,
        client_name    TEXT NOT NULL,
        scopes         TEXT NOT NULL,
        autonomous     INTEGER NOT NULL DEFAULT 0,
        created_at     INTEGER NOT NULL,
        last_used_at   INTEGER,
        revoked_at     INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_oauth_grants_owner ON mcp_oauth_grants(account_id, project_id, owner_sub);
      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        hash           TEXT PRIMARY KEY,
        grant_id       TEXT NOT NULL,
        kind           TEXT NOT NULL,
        expires_at     INTEGER NOT NULL,
        used_at        INTEGER,
        created_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_grant ON mcp_oauth_tokens(grant_id);
    `);
    // Permissions added since a database was made: off for every connection it holds.
    const have = new Set((this.#db.query("PRAGMA table_info(mcp_oauth_grants)").all() as Array<{ name: string }>).map((c) => c.name));
    for (const c of ["git", "unsandboxed"]) if (!have.has(c)) this.#db.exec(`ALTER TABLE mcp_oauth_grants ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  }

  clientCount(): number {
    return (this.#db.query("SELECT COUNT(*) AS n FROM mcp_oauth_clients").get() as { n: number }).n;
  }
  addClient(clientId: string, name: string, redirectUris: string[], at: number): void {
    this.#db.query("INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").run(clientId, name, JSON.stringify(redirectUris), at);
  }
  client(clientId: string): { name: string; redirectUris: string[] } | null {
    const r = this.#db.query("SELECT client_name, redirect_uris FROM mcp_oauth_clients WHERE client_id = ?").get(clientId) as { client_name: string; redirect_uris: string } | null;
    return r ? { name: r.client_name, redirectUris: JSON.parse(r.redirect_uris) as string[] } : null;
  }
  addGrant(row: Omit<GrantRow, "last_used_at" | "revoked_at" | "git" | "unsandboxed"> & { git?: number; unsandboxed?: number }): void {
    this.#db
      .query("INSERT INTO mcp_oauth_grants (id, account_id, project_id, owner_sub, client_id, client_name, scopes, autonomous, git, unsandboxed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.account_id, row.project_id, row.owner_sub, row.client_id, row.client_name, row.scopes, row.autonomous, row.git ?? 0, row.unsandboxed ?? 0, row.created_at);
  }
  setPermissions(grantId: string, p: { git: number; unsandboxed: number }): void {
    this.#db.query("UPDATE mcp_oauth_grants SET git = ?, unsandboxed = ? WHERE id = ? AND revoked_at IS NULL").run(p.git, p.unsandboxed, grantId);
  }
  grant(id: string): GrantRow | null {
    return this.#db.query("SELECT * FROM mcp_oauth_grants WHERE id = ?").get(id) as GrantRow | null;
  }
  grantsOf(accountId: string, projectId: string, ownerSub: string): GrantRow[] {
    return this.#db
      .query("SELECT * FROM mcp_oauth_grants WHERE account_id = ? AND project_id = ? AND owner_sub = ? AND revoked_at IS NULL ORDER BY created_at DESC")
      .all(accountId, projectId, ownerSub) as GrantRow[];
  }
  touch(grantId: string, at: number): void {
    this.#db.query("UPDATE mcp_oauth_grants SET last_used_at = ? WHERE id = ?").run(at, grantId);
  }
  revoke(grantId: string, at: number): void {
    this.#db.query("UPDATE mcp_oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(at, grantId);
    this.#db.query("DELETE FROM mcp_oauth_tokens WHERE grant_id = ?").run(grantId);
  }
  addToken(hash: string, grantId: string, kind: "access" | "refresh", expiresAt: number, at: number): void {
    this.#db.query("INSERT INTO mcp_oauth_tokens (hash, grant_id, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(hash, grantId, kind, expiresAt, at);
  }
  token(hash: string): { grant_id: string; kind: string; expires_at: number; used_at: number | null } | null {
    return this.#db.query("SELECT grant_id, kind, expires_at, used_at FROM mcp_oauth_tokens WHERE hash = ?").get(hash) as {
      grant_id: string;
      kind: string;
      expires_at: number;
      used_at: number | null;
    } | null;
  }
  /** Mark a refresh token used; false when it already was (a reuse). */
  useRefresh(hash: string, at: number): boolean {
    return this.#db.query("UPDATE mcp_oauth_tokens SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(at, hash).changes === 1;
  }
  sweep(at: number): void {
    this.#db.query("DELETE FROM mcp_oauth_tokens WHERE expires_at < ?").run(at);
    // Approved, but the sign-in never came back for its tokens.
    this.#db
      .query(
        "UPDATE mcp_oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL AND last_used_at IS NULL AND created_at < ? AND id NOT IN (SELECT grant_id FROM mcp_oauth_tokens)",
      )
      .run(at, at - UNCLAIMED_GRANT_TTL_MS);
    this.sweepClients(at - UNUSED_CLIENT_TTL_MS);
  }
  /** End connections approved before `approvedBefore` (their `grantDays` are up). */
  expireGrants(approvedBefore: number, at: number): void {
    this.#db.query("UPDATE mcp_oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL AND created_at < ?").run(at, approvedBefore);
    this.#db.query("DELETE FROM mcp_oauth_tokens WHERE grant_id IN (SELECT id FROM mcp_oauth_grants WHERE revoked_at IS NOT NULL)").run();
  }
  /**
   * Forget clients registered before `before` that no connection uses or
   * used in the last 30 days (a connector re-adding itself after a revoke
   * keeps its registration: claude.ai reuses its client id).
   */
  sweepClients(before: number): void {
    this.#db
      .query(
        "DELETE FROM mcp_oauth_clients WHERE created_at < ? AND client_id NOT IN (SELECT client_id FROM mcp_oauth_grants WHERE revoked_at IS NULL OR revoked_at >= ?)",
      )
      .run(before, before - RECENT_GRANT_KEEP_MS);
  }
}

type Audit = (subject: string, action: string, detail: string) => void;

export class McpOAuthServer {
  readonly #store: McpOAuthStore;
  readonly #cfg: McpOAuthConfig;
  readonly #audit: Audit;
  readonly #now: () => number;
  readonly #pairings = new Map<string, Pairing>();
  readonly #codes = new Map<string, AuthCode>();
  readonly #hits = new Map<string, number[]>();
  readonly #wrongCodes = new Map<string, number[]>();
  readonly #secureCookie: boolean;
  #lastSweep = 0;

  constructor(opts: { store: McpOAuthStore; config: McpOAuthConfig; audit: Audit; now?: () => number }) {
    this.#store = opts.store;
    this.#cfg = { ...opts.config, publicUrl: new URL(opts.config.publicUrl).origin };
    this.#audit = opts.audit;
    this.#now = opts.now ?? Date.now;
    this.#secureCookie = this.#cfg.publicUrl.startsWith("https:");
  }

  /** Where the protected resource's metadata is, for `/mcp/control`'s 401 `WWW-Authenticate`. */
  get resourceMetadataUrl(): string {
    return `${this.#cfg.publicUrl}${OAUTH_PATHS.resourceMetadata}${CONTROL_MCP_PATH}`;
  }

  /** The endpoints' responses; null for a path that isn't one of them. */
  async handle(req: Request, url: URL, ip: string): Promise<Response | null> {
    const p = url.pathname;
    if (p === OAUTH_PATHS.resourceMetadata || p === `${OAUTH_PATHS.resourceMetadata}${CONTROL_MCP_PATH}`) return req.method === "GET" ? this.#json(this.#resourceMetadata()) : this.#method();
    if (p === OAUTH_PATHS.serverMetadata || p === `${OAUTH_PATHS.serverMetadata}${CONTROL_MCP_PATH}`) return req.method === "GET" ? this.#json(this.#serverMetadata()) : this.#method();
    if (p === OAUTH_PATHS.register) {
      if (req.method !== "POST") return this.#method();
      if (!this.#rateOk(`reg:${ip}`, 10)) return this.#oauthError(429, "slow_down", "too many registrations");
      return this.#register(req);
    }
    if (p === OAUTH_PATHS.authorize) {
      if (req.method !== "GET") return this.#method();
      if (!this.#rateOk(`auth:${ip}`, 20)) return this.#page(429, "Too many sign-ins", "Wait a minute and try again.");
      return this.#authorize(url, ip);
    }
    if (p === OAUTH_PATHS.wait) return req.method === "GET" ? this.#wait(req, url) : this.#method();
    if (p === OAUTH_PATHS.token) {
      if (req.method !== "POST") return this.#method();
      if (!this.#rateOk(`tok:${ip}`, 60)) return this.#oauthError(429, "slow_down", "too many token requests");
      return this.#token(req);
    }
    return null;
  }

  // ── Metadata ────────────────────────────────────────────────────────────

  #resourceMetadata(): Record<string, unknown> {
    return {
      resource: `${this.#cfg.publicUrl}${CONTROL_MCP_PATH}`,
      authorization_servers: [this.#cfg.publicUrl],
      scopes_supported: ["codeoid", "offline_access"],
      bearer_methods_supported: ["header"],
      resource_name: "codeoid",
    };
  }

  #serverMetadata(): Record<string, unknown> {
    const u = this.#cfg.publicUrl;
    return {
      issuer: u,
      authorization_endpoint: `${u}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${u}${OAUTH_PATHS.token}`,
      registration_endpoint: `${u}${OAUTH_PATHS.register}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["codeoid", "offline_access"],
      authorization_response_iss_parameter_supported: true,
    };
  }

  // ── Registration (RFC 7591) ─────────────────────────────────────────────

  async #register(req: Request): Promise<Response> {
    const body = await this.#jsonBody(req);
    if (!body) return this.#oauthError(400, "invalid_client_metadata", "a JSON body is required");
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every((u) => typeof u === "string")) {
      return this.#oauthError(400, "invalid_redirect_uri", "redirect_uris: one to five strings");
    }
    const refused = (uris as string[]).find((u) => !allowedRedirectUri(u, this.#cfg.redirectUris));
    if (refused) return this.#oauthError(400, "invalid_redirect_uri", `not an allowed redirect URI: ${refused.slice(0, 200)}`);
    if (this.#store.clientCount() >= MAX_CLIENTS) this.#store.sweepClients(this.#now() - UNUSED_CLIENT_TTL_MS);
    if (this.#store.clientCount() >= MAX_CLIENTS) return this.#oauthError(400, "invalid_client_metadata", "too many registered clients");
    const name = (typeof body.client_name === "string" ? body.client_name : "MCP client").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 100) || "MCP client";
    const clientId = `mcpc_${randomBytes(16).toString("base64url")}`;
    const at = this.#now();
    this.#store.addClient(clientId, name, uris as string[], at);
    this.#audit("anonymous:oauth", "mcp.oauth.register", `client=${clientId} name=${JSON.stringify(name)} redirects=${(uris as string[]).map((u) => u.slice(0, 200)).join(",")}`);
    return this.#json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(at / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  }

  // ── Sign-in: authorize, then wait for the owner ─────────────────────────

  #authorize(url: URL, ip: string): Response {
    const q = url.searchParams;
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const client = clientId ? this.#store.client(clientId) : null;
    // A bad client or redirect is never redirected to (RFC 6749 §4.1.2.1).
    if (!client) return this.#page(400, "Unknown client", "This sign-in names a client codeoid doesn't know. Add the connector again.");
    if (!client.redirectUris.includes(redirectUri)) return this.#page(400, "Wrong redirect", "This sign-in's redirect isn't one its client registered.");
    const state = q.get("state");
    const fail = (error: string, description: string) => this.#redirect(redirectUri, { error, error_description: description, state, iss: this.#cfg.publicUrl });
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "only code");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return fail("invalid_request", "PKCE with S256 is required");
    const resource = q.get("resource");
    if (resource && !sameResource(resource, `${this.#cfg.publicUrl}${CONTROL_MCP_PATH}`)) return fail("invalid_target", "unknown resource");
    this.#sweep();
    const waiting = [...this.#pairings.values()].filter((x) => x.status === "pending");
    if (waiting.filter((x) => x.ip === ip).length >= MAX_PENDING_PER_IP || waiting.length >= MAX_PENDING) {
      return fail("temporarily_unavailable", "too many sign-ins waiting");
    }
    const at = this.#now();
    const pairing: Pairing = {
      id: randomBytes(18).toString("base64url"),
      browserKey: randomBytes(18).toString("base64url"),
      code: this.#pairingCode(),
      ip,
      clientId,
      clientName: client.name,
      redirectUri,
      redirectHost: new URL(redirectUri).host,
      challenge,
      state,
      createdAt: at,
      expiresAt: at + PAIRING_TTL_MS,
      status: "pending",
    };
    this.#pairings.set(pairing.id, pairing);
    this.#audit("anonymous:oauth", "mcp.oauth.pair_request", `client=${clientId}`);
    // The page that waits is bound to this browser, so a link to it opens nothing elsewhere.
    return new Response(null, {
      status: 303,
      headers: {
        location: `${OAUTH_PATHS.wait}?pair=${pairing.id}`,
        "set-cookie": `${this.#cookieName(pairing.id)}=${pairing.browserKey}; Path=/mcp/oauth; HttpOnly;${this.#secureCookie ? " Secure;" : ""} SameSite=Lax; Max-Age=${PAIRING_TTL_MS / 1000}`,
        "cache-control": "no-store",
      },
    });
  }

  #wait(req: Request, url: URL): Response {
    this.#sweep();
    const pairing = this.#pairings.get(url.searchParams.get("pair") ?? "");
    const cookie = pairing ? readCookie(req, this.#cookieName(pairing.id)) : null;
    if (!pairing || !cookie || !sameString(cookie, pairing.browserKey)) {
      return this.#page(400, "Sign-in not found", "This sign-in has ended or belongs to another browser. Add the connector again.");
    }
    if (pairing.status === "denied") {
      this.#pairings.delete(pairing.id);
      return this.#redirect(pairing.redirectUri, { error: "access_denied", error_description: "the owner declined", state: pairing.state, iss: this.#cfg.publicUrl });
    }
    if (pairing.status === "approved" && pairing.grantId) {
      pairing.status = "consumed";
      this.#pairings.delete(pairing.id);
      const code = randomBytes(32).toString("base64url");
      this.#codes.set(sha256(code), { grantId: pairing.grantId, clientId: pairing.clientId, redirectUri: pairing.redirectUri, challenge: pairing.challenge, expiresAt: this.#now() + CODE_TTL_MS });
      return this.#redirect(pairing.redirectUri, { code, state: pairing.state, iss: this.#cfg.publicUrl });
    }
    const minutes = Math.max(1, Math.ceil((pairing.expiresAt - this.#now()) / 60_000));
    return this.#page(
      200,
      "Approve this connection in codeoid",
      `<p><b>${escapeHtml(pairing.clientName)}</b> (returning to <code>${escapeHtml(pairing.redirectHost)}</code>) asks to drive your codeoid sessions.</p>
<p class="code">${escapeHtml(pairing.code)}</p>
<p>Type this code into a codeoid you're signed in to:</p>
<ul><li>the web UI: Settings → Connections</li><li>a terminal: <code>codeoid mcp connections approve ${escapeHtml(pairing.code)}</code> (add <code>--autonomous</code> to let it start sandboxed autonomous sessions; <code>--help</code> lists what else it can be allowed)</li></ul>
<p class="muted">Only if you opened this sign-in yourself, just now. Never type a code someone else sent you. This page checks again every few seconds; the code expires in ${minutes} min.</p>`,
      3,
    );
  }

  /** Pending sign-ins, without their codes: approving one means typing the code its page shows. */
  pending(): PendingPairing[] {
    this.#sweep();
    return [...this.#pairings.values()]
      .filter((x) => x.status === "pending")
      .map(({ clientId, clientName, redirectHost, createdAt, expiresAt }) => ({ clientId, clientName, redirectHost, createdAt, expiresAt }));
  }

  /**
   * The owner approves a pairing by the code they typed: a grant for them,
   * delegated, with the scopes chosen — never more than the approver holds.
   */
  approve(code: string, owner: AuthContext, opts: GrantPermissions): { ok: true; grant: McpGrant } | { ok: false; error: string } {
    const held = new Set(owner.scopes as string[]);
    if (opts.unsandboxed && !opts.autonomous) return { ok: false, error: UNSANDBOXED_NEEDS_AUTONOMY };
    if (opts.autonomous && !held.has(SCOPES.SESSION_APPROVE)) return { ok: false, error: "allowing autonomous sessions needs session:approve, which your token lacks" };
    const pairing = this.#codeLookup(code, owner);
    if ("error" in pairing) return { ok: false, error: pairing.error };
    const scopes = [...OPERATE_SCOPES, ...(opts.autonomous ? AUTONOMOUS_SCOPES : [])].filter((s) => held.has(s));
    const id = `mcpg_${randomBytes(12).toString("base64url")}`;
    const at = this.#now();
    this.#store.addGrant({
      id,
      account_id: owner.accountId,
      project_id: owner.projectId,
      owner_sub: owner.sub,
      client_id: pairing.clientId,
      client_name: pairing.clientName,
      scopes: JSON.stringify(scopes),
      autonomous: opts.autonomous ? 1 : 0,
      git: opts.git ? 1 : 0,
      unsandboxed: opts.unsandboxed ? 1 : 0,
      created_at: at,
    });
    pairing.status = "approved";
    pairing.grantId = id;
    this.#audit(owner.sub, "mcp.oauth.approve", `grant=${id} client=${pairing.clientId} autonomous=${opts.autonomous} git=${opts.git === true} unsandboxed=${opts.unsandboxed === true}`);
    return {
      ok: true,
      grant: { id, clientId: pairing.clientId, clientName: pairing.clientName, scopes, autonomous: opts.autonomous, git: opts.git === true, unsandboxed: opts.unsandboxed === true, createdAt: at, lastUsedAt: null },
    };
  }

  /**
   * The owner changes what one of their live connections may do (`git`, `unsandboxed`; what isn't named stays).
   * Read on every use, so a permission taken back stops at once. The caller has checked it is the owner's own
   * undelegated token: a connection never reaches this.
   */
  setPermissions(id: string, owner: AuthContext, p: { git?: boolean; unsandboxed?: boolean }): { ok: true; grant: McpGrant } | { ok: false; error: string } {
    const g = this.#ownGrant(id, owner);
    if (!g) return { ok: false, error: "No such connection of yours" };
    if (p.unsandboxed && g.autonomous !== 1) return { ok: false, error: UNSANDBOXED_NEEDS_AUTONOMY };
    if (p.unsandboxed && !(owner.scopes as string[]).includes(SCOPES.SESSION_APPROVE)) return { ok: false, error: "allowing sessions without a sandbox needs session:approve, which your token lacks" };
    const next = { git: p.git === undefined ? g.git : p.git ? 1 : 0, unsandboxed: p.unsandboxed === undefined ? g.unsandboxed : p.unsandboxed ? 1 : 0 };
    this.#store.setPermissions(id, next);
    this.#audit(owner.sub, "mcp.oauth.permissions", `grant=${id} git=${next.git === 1} unsandboxed=${next.unsandboxed === 1}`);
    return { ok: true, grant: toGrant({ ...g, ...next }) };
  }

  /** Whether connection `id` may use its owner's git remotes: `allowed`, `off`, or `ended` (it is no live connection of `owner`'s). Asked on every use. */
  gitOf(id: string, owner: Pick<AuthContext, "sub" | "accountId" | "projectId">): "allowed" | "off" | "ended" {
    const g = this.#ownGrant(id, owner);
    return !g ? "ended" : g.git === 1 ? "allowed" : "off";
  }

  /** One of the owner's connections that hasn't ended, or null. */
  #ownGrant(id: string, owner: Pick<AuthContext, "sub" | "accountId" | "projectId">): GrantRow | null {
    const g = this.#store.grant(id);
    if (!g || g.revoked_at || this.#expired(g) || g.account_id !== owner.accountId || g.project_id !== owner.projectId || g.owner_sub !== owner.sub) return null;
    return g;
  }

  deny(code: string, owner: AuthContext): boolean {
    const pairing = this.#codeLookup(code, owner);
    if ("error" in pairing) return false;
    pairing.status = "denied";
    this.#audit(owner.sub, "mcp.oauth.deny", `client=${pairing.clientId}`);
    return true;
  }

  /** The owner's connections (ended ones aren't). */
  grants(owner: AuthContext): McpGrant[] {
    this.#sweep();
    return this.#store
      .grantsOf(owner.accountId, owner.projectId, owner.sub)
      .filter((g) => !this.#expired(g))
      .map(toGrant);
  }

  /** Revoke one of the owner's connections: its tokens stop working at once. */
  revoke(id: string, owner: AuthContext): boolean {
    const g = this.#store.grant(id);
    if (!g || g.revoked_at || g.account_id !== owner.accountId || g.project_id !== owner.projectId || g.owner_sub !== owner.sub) return false;
    this.#store.revoke(id, this.#now());
    this.#audit(owner.sub, "mcp.oauth.revoke", `grant=${id}`);
    return true;
  }

  // ── Tokens ───────────────────────────────────────────────────────────────

  async #token(req: Request): Promise<Response> {
    const form = await this.#formBody(req);
    if (!form) return this.#oauthError(400, "invalid_request", "a form body is required");
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return this.#exchangeCode(form);
    if (grantType === "refresh_token") return this.#refresh(form);
    return this.#oauthError(400, "unsupported_grant_type", "authorization_code or refresh_token");
  }

  #exchangeCode(form: URLSearchParams): Response {
    const code = form.get("code") ?? "";
    const key = sha256(code);
    const entry = this.#codes.get(key);
    this.#codes.delete(key); // single use, whatever happens next
    const verifier = form.get("code_verifier") ?? "";
    if (!entry || entry.expiresAt < this.#now()) return this.#oauthError(400, "invalid_grant", "unknown or expired code");
    const redirect = form.get("redirect_uri");
    if (form.get("client_id") !== entry.clientId || (redirect !== null && redirect !== entry.redirectUri)) return this.#oauthError(400, "invalid_grant", "client or redirect mismatch");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameString(createHash("sha256").update(verifier).digest("base64url"), entry.challenge)) {
      return this.#oauthError(400, "invalid_grant", "PKCE verification failed");
    }
    const g = this.#store.grant(entry.grantId);
    if (!g || g.revoked_at || this.#expired(g)) return this.#oauthError(400, "invalid_grant", "the connection was revoked");
    this.#audit(g.owner_sub, "mcp.oauth.token", `grant=${g.id}`);
    return this.#issue(g);
  }

  #refresh(form: URLSearchParams): Response {
    const presented = form.get("refresh_token") ?? "";
    const hash = sha256(presented);
    const row = presented.startsWith(REFRESH_TOKEN_PREFIX) ? this.#store.token(hash) : null;
    if (!row || row.kind !== "refresh") return this.#oauthError(400, "invalid_grant", "unknown refresh token");
    const g = this.#store.grant(row.grant_id);
    if (!g || g.revoked_at) return this.#oauthError(400, "invalid_grant", "the connection was revoked");
    if (form.get("client_id") !== g.client_id) return this.#oauthError(400, "invalid_grant", "client mismatch");
    if (this.#expired(g)) return this.#oauthError(400, "invalid_grant", "the connection has ended; add the connector again");
    if (!this.#store.useRefresh(hash, this.#now())) {
      // A retry of a refresh whose answer was lost: refused, the connection kept.
      if (row.used_at !== null && this.#now() - row.used_at < REFRESH_RETRY_GRACE_MS) {
        this.#audit(g.owner_sub, "mcp.oauth.refresh_retry", `grant=${g.id}`);
        return this.#oauthError(400, "invalid_grant", "refresh token already used");
      }
      // Used before: someone else holds a copy. End the whole connection.
      this.#store.revoke(g.id, this.#now());
      this.#audit(g.owner_sub, "mcp.oauth.refresh_reuse", `grant=${g.id} revoked`);
      return this.#oauthError(400, "invalid_grant", "refresh token reused; the connection was revoked");
    }
    if (row.expires_at < this.#now()) return this.#oauthError(400, "invalid_grant", "refresh token expired");
    return this.#issue(g);
  }

  #issue(g: GrantRow): Response {
    this.#sweep();
    const at = this.#now();
    const access = token(ACCESS_TOKEN_PREFIX);
    const refresh = token(REFRESH_TOKEN_PREFIX);
    const accessTtl = this.#cfg.accessTokenMinutes * 60_000;
    this.#store.addToken(sha256(access), g.id, "access", at + accessTtl, at);
    this.#store.addToken(sha256(refresh), g.id, "refresh", at + this.#cfg.refreshTokenDays * 86_400_000, at);
    return this.#json({ access_token: access, token_type: "Bearer", expires_in: Math.floor(accessTtl / 1000), refresh_token: refresh, scope: "codeoid offline_access" });
  }

  /** An access token as the principal it acts as: the owner, delegated, with the grant's scopes. */
  verifyAccessToken(presented: string): AuthContext {
    const row = presented.startsWith(ACCESS_TOKEN_PREFIX) ? this.#store.token(sha256(presented)) : null;
    const now = this.#now();
    if (!row || row.kind !== "access" || row.expires_at <= now) throw new Error("invalid token");
    const g = this.#store.grant(row.grant_id);
    if (!g || g.revoked_at || this.#expired(g)) throw new Error("invalid token");
    if (!g.last_used_at || now - g.last_used_at > 60_000) this.#store.touch(g.id, now);
    return {
      sub: g.owner_sub,
      name: `mcp:${g.client_name}`,
      scopes: JSON.parse(g.scopes) as Scope[],
      delegationDepth: 1,
      delegatedBy: g.owner_sub,
      connection: { id: g.id, unsandboxed: g.unsandboxed === 1 && g.autonomous === 1 },
      accountId: g.account_id,
      projectId: g.project_id,
      exp: Math.floor(row.expires_at / 1000),
    };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  #expired(g: GrantRow): boolean {
    return this.#now() >= g.created_at + this.#cfg.grantDays * 86_400_000;
  }

  /** The pending sign-in with this code. Wrong codes are counted per owner; past the limit nothing is looked up. */
  #codeLookup(code: string, owner: AuthContext): Pairing | { error: string } {
    this.#sweep();
    const key = `${owner.accountId}\u0000${owner.projectId}\u0000${owner.sub}`;
    const now = this.#now();
    const wrong = (this.#wrongCodes.get(key) ?? []).filter((t) => now - t < WRONG_CODE_WINDOW_MS);
    if (wrong.length >= MAX_WRONG_CODES) return { error: "too many wrong codes; wait a few minutes" };
    const want = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
    for (const p of this.#pairings.values()) {
      if (p.status === "pending" && sameString(p.code.replace(/-/g, ""), want)) {
        this.#wrongCodes.delete(key);
        return p;
      }
    }
    wrong.push(now);
    this.#wrongCodes.set(key, wrong);
    return { error: "no sign-in is waiting with that code (it may have expired)" };
  }

  #pairingCode(): string {
    const bytes = randomBytes(8);
    const chars = [...bytes].map((b) => PAIRING_ALPHABET[b % PAIRING_ALPHABET.length]).join("");
    return `${chars.slice(0, 4)}-${chars.slice(4)}`;
  }

  #cookieName(pairingId: string): string {
    return `codeoid_pair_${pairingId.slice(0, 16)}`;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, p] of this.#pairings) if (p.expiresAt < now) this.#pairings.delete(id);
    for (const [k, c] of this.#codes) if (c.expiresAt < now) this.#codes.delete(k);
    if (now - this.#lastSweep > 3_600_000) {
      this.#lastSweep = now;
      this.#store.expireGrants(now - this.#cfg.grantDays * 86_400_000, now);
      this.#store.sweep(now);
      for (const [k, v] of this.#wrongCodes) if (v.every((t) => now - t >= WRONG_CODE_WINDOW_MS)) this.#wrongCodes.delete(k);
    }
  }

  #rateOk(key: string, perMinute: number): boolean {
    const now = this.#now();
    const hits = (this.#hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= perMinute) {
      this.#hits.delete(key);
      this.#hits.set(key, hits);
      return false;
    }
    hits.push(now);
    // Re-inserted, so the map's order is by last use and eviction takes the idlest keys.
    this.#hits.delete(key);
    this.#hits.set(key, hits);
    if (this.#hits.size > MAX_RATE_KEYS) {
      // Drop windows that have ended, then the oldest keys: never every counter at once.
      for (const [k, v] of this.#hits) if (v.every((t) => now - t >= 60_000)) this.#hits.delete(k);
      for (const k of this.#hits.keys()) {
        if (this.#hits.size <= MAX_RATE_KEYS / 2) break;
        if (k !== key) this.#hits.delete(k);
      }
    }
    return true;
  }

  async #jsonBody(req: Request): Promise<Record<string, unknown> | null> {
    try {
      const text = await req.text();
      if (text.length > 16_384) return null;
      const v = JSON.parse(text) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async #formBody(req: Request): Promise<URLSearchParams | null> {
    try {
      const text = await req.text();
      if (text.length > 16_384) return null;
      if ((req.headers.get("content-type") ?? "").includes("application/json")) {
        const v = JSON.parse(text) as Record<string, unknown>;
        return new URLSearchParams(Object.entries(v).filter(([, x]) => typeof x === "string") as [string, string][]);
      }
      return new URLSearchParams(text);
    } catch {
      return null;
    }
  }

  #json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }

  #oauthError(status: number, error: string, description: string): Response {
    return this.#json({ error, error_description: description }, status);
  }

  #method(): Response {
    return new Response("Method Not Allowed", { status: 405 });
  }

  #redirect(uri: string, params: Record<string, string | null>): Response {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  #page(status: number, title: string, body: string, refreshSeconds?: number): Response {
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ""}<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#111}h1{font-size:1.3rem}.code{font:700 2rem/1 ui-monospace,monospace;letter-spacing:.15em;padding:.8rem;background:#f2f2f2;border-radius:8px;text-align:center}.muted{color:#666;font-size:.9rem}code{background:#f2f2f2;padding:0 .25rem;border-radius:4px}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body.startsWith("<") ? body : `<p>${escapeHtml(body)}</p>`}</body></html>`;
    return new Response(html, {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    });
  }
}

function toGrant(g: GrantRow): McpGrant {
  return {
    id: g.id,
    clientId: g.client_id,
    clientName: g.client_name,
    scopes: JSON.parse(g.scopes) as Scope[],
    autonomous: g.autonomous === 1,
    git: g.git === 1,
    unsandboxed: g.unsandboxed === 1,
    createdAt: g.created_at,
    lastUsedAt: g.last_used_at,
  };
}

/** Two resource URLs name the same thing: same origin (case, default port), same path less trailing slashes. */
function sameResource(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "") && !x.search && !x.hash;
  } catch {
    return false;
  }
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * The verifier `/mcp/control` uses when the OAuth front door is on: a token
 * this daemon issued (its prefix) is looked up here; anything else goes to the
 * daemon's own verifier unchanged. Never handed to the WebSocket.
 */
export class ControlTokenVerifier implements TokenVerifier {
  readonly mode: TokenVerifier["mode"];
  constructor(
    private readonly inner: TokenVerifier,
    private readonly oauth: McpOAuthServer,
  ) {
    this.mode = inner.mode;
  }
  async verify(presented: string): Promise<AuthContext> {
    if (presented.startsWith(ACCESS_TOKEN_PREFIX)) return this.oauth.verifyAccessToken(presented);
    return this.inner.verify(presented);
  }
}
