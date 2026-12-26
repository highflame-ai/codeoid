/**
 * /mcp/control's OAuth front door (docs/mcp-control.md, "Connect Claude as a
 * connector"): discovery, registration, the pairing sign-in, PKCE, tokens,
 * rotation and revocation; and, against a real daemon, the whole sign-in a
 * claude.ai connector makes, then driving a session with the token.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { McpControlConfig } from "../config.js";
import { mintLocalToken } from "../daemon/local-auth.js";
import { CONTROL_MCP_PATH } from "../daemon/mcp/control-path.js";
import { ACCESS_TOKEN_PREFIX, allowedRedirectUri, CLAUDE_CALLBACKS, ControlTokenVerifier, McpOAuthServer, McpOAuthStore, OAUTH_PATHS } from "../daemon/mcp/oauth-server.js";
import { DaemonServer } from "../daemon/server.js";
import type { TokenVerifier } from "../daemon/verifier.js";
import { ALL_SCOPES, SCOPES } from "../protocol/scopes.js";
import type { AuthContext } from "../protocol/types.js";

const PUBLIC = "https://codeoid.example.com";
const CALLBACK = CLAUDE_CALLBACKS[0];
const OWNER: AuthContext = { sub: "user:owner", scopes: [...ALL_SCOPES], delegationDepth: 0, accountId: "acc", projectId: "proj" };

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function setup(now: { t: number }) {
  const audit: string[] = [];
  const server = new McpOAuthServer({
    store: new McpOAuthStore(new Database(":memory:")),
    config: { publicUrl: `${PUBLIC}/`, redirectUris: [], accessTokenMinutes: 60, refreshTokenDays: 30, grantDays: 90 },
    audit: (_s, action) => audit.push(action),
    now: () => now.t,
  });
  const call = (method: string, path: string, init: { body?: string; type?: string; cookie?: string } = {}) =>
    server.handle(
      new Request(`${PUBLIC}${path}`, {
        method,
        headers: { ...(init.type ? { "content-type": init.type } : {}), ...(init.cookie ? { cookie: init.cookie } : {}) },
        ...(init.body !== undefined ? { body: init.body } : {}),
      }),
      new URL(`${PUBLIC}${path}`),
      "203.0.113.9",
    );
  const register = async (redirects: string[] = [CALLBACK]) => {
    const r = (await call("POST", OAUTH_PATHS.register, { body: JSON.stringify({ client_name: "Claude", redirect_uris: redirects }), type: "application/json" })) as Response;
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  /** Through the sign-in up to the waiting page: its location, cookie and code. */
  const startSignIn = async (clientId: string, challenge: string, state = "st-1") => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state, resource: `${PUBLIC}${CONTROL_MCP_PATH}` });
    const r = (await call("GET", `${OAUTH_PATHS.authorize}?${q}`)) as Response;
    expect(r.status).toBe(303);
    const location = r.headers.get("location") as string;
    const cookie = (r.headers.get("set-cookie") as string).split(";")[0] as string;
    const page = (await call("GET", location, { cookie })) as Response;
    const html = await page.text();
    const code = /class="code">([A-Z0-9-]+)</.exec(html)?.[1] as string;
    return { location, cookie, code, page };
  };
  const tokenCall = (params: Record<string, string>) => call("POST", OAUTH_PATHS.token, { body: new URLSearchParams(params).toString(), type: "application/x-www-form-urlencoded" }) as Promise<Response>;
  /** A full sign-in, approved: the token response. */
  const signIn = async (opts: { autonomous?: boolean } = {}) => {
    const { body } = await register();
    const clientId = body.client_id as string;
    const { verifier, challenge } = pkce();
    const s = await startSignIn(clientId, challenge);
    expect(server.approve(s.code, OWNER, { autonomous: opts.autonomous === true }).ok).toBe(true);
    const done = (await call("GET", s.location, { cookie: s.cookie })) as Response;
    const back = new URL(done.headers.get("location") as string);
    const tok = await tokenCall({ grant_type: "authorization_code", code: back.searchParams.get("code") as string, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier });
    return { clientId, tokens: (await tok.json()) as { access_token: string; refresh_token: string; expires_in: number } };
  };
  return { server, call, register, startSignIn, tokenCall, signIn, audit };
}

describe("discovery", () => {
  it("serves protected-resource and authorization-server metadata from the public URL", async () => {
    const { call } = setup({ t: 1_000 });
    const prm = (await (await call("GET", `${OAUTH_PATHS.resourceMetadata}${CONTROL_MCP_PATH}`))?.json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: `${PUBLIC}${CONTROL_MCP_PATH}`, authorization_servers: [PUBLIC] });
    const as = (await (await call("GET", OAUTH_PATHS.serverMetadata))?.json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${PUBLIC}${OAUTH_PATHS.token}`,
      registration_endpoint: `${PUBLIC}${OAUTH_PATHS.register}`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect(as.scopes_supported).toContain("offline_access");
    expect(await call("GET", "/somewhere-else")).toBeNull();
  });
});

describe("registration", () => {
  it("forgets clients no connection uses after an hour, so the cap frees up", async () => {
    const now = { t: 1_000 };
    const store = new McpOAuthStore(new Database(":memory:"));
    store.addClient("mcpc_old", "x", [CALLBACK], now.t);
    store.addClient("mcpc_revoked", "y", [CALLBACK], now.t);
    store.addGrant({ id: "g", account_id: "a", project_id: "p", owner_sub: "o", client_id: "mcpc_revoked", client_name: "y", scopes: "[]", autonomous: 0, created_at: now.t });
    store.revoke("g", now.t + 5);
    store.sweepClients(now.t + 10);
    // One whose connection just ended keeps its registration (claude.ai reconnects with the same client id).
    expect(store.client("mcpc_old")).toBeNull();
    expect(store.client("mcpc_revoked")).not.toBeNull();
  });

  it("a public URL is one spelling: case and the default port don't break the resource check", async () => {
    const server = new McpOAuthServer({
      store: new McpOAuthStore(new Database(":memory:")),
      config: { publicUrl: "https://Codeoid.Example.com:443", redirectUris: [], accessTokenMinutes: 60, refreshTokenDays: 30, grantDays: 90 },
      audit: () => {},
    });
    expect(server.resourceMetadataUrl).toBe(`${PUBLIC}${OAUTH_PATHS.resourceMetadata}${CONTROL_MCP_PATH}`);
  });

  it("takes claude.ai's callback and loopback ones, and refuses any other redirect", async () => {
    const { register } = setup({ t: 1_000 });
    expect((await register([CALLBACK])).status).toBe(201);
    expect((await register(["http://127.0.0.1:6274/callback"])).status).toBe(201);
    for (const bad of [["https://evil.example/cb"], ["http://evil.example/cb"], ["https://claude.ai/api/mcp/auth_callback/x"], [], ["javascript:alert(1)"]]) {
      expect((await register(bad)).status).toBe(400);
    }
    expect(allowedRedirectUri("https://mine.example/cb", ["https://mine.example/cb"])).toBe(true);
  });
});

describe("the pairing sign-in", () => {
  let env: ReturnType<typeof setup>;
  let clientId: string;
  beforeEach(async () => {
    env = setup({ t: 1_000 });
    clientId = (await env.register()).body.client_id as string;
  });

  it("never redirects for an unknown client or an unregistered redirect", async () => {
    const q = (o: Record<string, string>) => new URLSearchParams({ response_type: "code", redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256", ...o });
    const unknown = (await env.call("GET", `${OAUTH_PATHS.authorize}?${q({ client_id: "mcpc_nope" })}`)) as Response;
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("location")).toBeNull();
    const wrong = (await env.call("GET", `${OAUTH_PATHS.authorize}?${q({ client_id: clientId, redirect_uri: "https://claude.com/api/mcp/auth_callback" })}`)) as Response;
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("location")).toBeNull();
  });

  it("requires PKCE with S256, back to the client as an error", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: "x".repeat(43), code_challenge_method: "plain", state: "s" });
    const r = (await env.call("GET", `${OAUTH_PATHS.authorize}?${q}`)) as Response;
    const back = new URL(r.headers.get("location") as string);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("error")).toBe("invalid_request");
    expect(back.searchParams.get("state")).toBe("s");
  });

  it("waits on the owner: the page shows the code, only to the browser that started it", async () => {
    const s = await env.startSignIn(clientId, pkce().challenge);
    expect(s.page.status).toBe(200);
    expect(s.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    // The owner's list never carries the code: approving means reading it off this page.
    expect(env.server.pending()).toEqual([expect.objectContaining({ clientName: "Claude", redirectHost: "claude.ai" })]);
    expect(JSON.stringify(env.server.pending())).not.toContain(s.code);
    const elsewhere = (await env.call("GET", s.location)) as Response;
    expect(elsewhere.status).toBe(400);
    const otherCookie = (await env.call("GET", s.location, { cookie: s.cookie.replace(/=.*/, "=forged") })) as Response;
    expect(otherCookie.status).toBe(400);
  });

  it("approved: back to claude.ai with a code, the state and the issuer", async () => {
    const s = await env.startSignIn(clientId, pkce().challenge, "the-state");
    expect(env.server.approve(s.code.toLowerCase(), OWNER, { autonomous: false }).ok).toBe(true);
    const r = (await env.call("GET", s.location, { cookie: s.cookie })) as Response;
    const back = new URL(r.headers.get("location") as string);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("code")).toBeTruthy();
    expect(back.searchParams.get("state")).toBe("the-state");
    expect(back.searchParams.get("iss")).toBe(PUBLIC);
    // The pairing is spent.
    expect(env.server.approve(s.code, OWNER, { autonomous: false }).ok).toBe(false);
  });

  it("declined: back to claude.ai with access_denied", async () => {
    const s = await env.startSignIn(clientId, pkce().challenge);
    expect(env.server.deny(s.code, OWNER)).toBe(true);
    const r = (await env.call("GET", s.location, { cookie: s.cookie })) as Response;
    expect(new URL(r.headers.get("location") as string).searchParams.get("error")).toBe("access_denied");
  });

  it("an error back to the client carries the issuer (RFC 9207)", async () => {
    const q = new URLSearchParams({ response_type: "token", client_id: clientId, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const r = (await env.call("GET", `${OAUTH_PATHS.authorize}?${q}`)) as Response;
    expect(new URL(r.headers.get("location") as string).searchParams.get("iss")).toBe(PUBLIC);
  });

  it("an approval never grants more than the approver holds", async () => {
    const narrow: AuthContext = { ...OWNER, scopes: [SCOPES.SETTINGS_WRITE, SCOPES.SESSION_LIST, SCOPES.SESSION_SEND] };
    const s = await env.startSignIn(clientId, pkce().challenge);
    const auto = env.server.approve(s.code, narrow, { autonomous: true });
    expect(auto.ok).toBe(false);
    const ok = env.server.approve(s.code, narrow, { autonomous: false });
    expect(ok.ok && ok.grant.scopes).toEqual([SCOPES.SESSION_LIST, SCOPES.SESSION_SEND]);
  });

  it("wrong codes are counted per owner: past ten, even the right one waits", async () => {
    const s = await env.startSignIn(clientId, pkce().challenge);
    for (let i = 0; i < 10; i++) expect(env.server.approve(`ZZZZ-ZZZ${i}`, OWNER, { autonomous: false }).ok).toBe(false);
    const blocked = env.server.approve(s.code, OWNER, { autonomous: false });
    expect(!blocked.ok && blocked.error).toContain("too many wrong codes");
    // Another owner isn't held back by them.
    expect(env.server.approve(s.code, { ...OWNER, sub: "user:other" }, { autonomous: false }).ok).toBe(true);
  });

  it("one address holds at most three sign-ins waiting", async () => {
    for (let i = 0; i < 3; i++) await env.startSignIn(clientId, pkce().challenge);
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const r = (await env.call("GET", `${OAUTH_PATHS.authorize}?${q}`)) as Response;
    expect(new URL(r.headers.get("location") as string).searchParams.get("error")).toBe("temporarily_unavailable");
  });

  it("a pairing code expires", async () => {
    const now = { t: 1_000 };
    const e = setup(now);
    const id = (await e.register()).body.client_id as string;
    const s = await e.startSignIn(id, pkce().challenge);
    now.t += 11 * 60_000;
    expect(e.server.approve(s.code, OWNER, { autonomous: false }).ok).toBe(false);
    expect(e.server.pending()).toEqual([]);
  });
});

describe("tokens", () => {
  it("the code needs the PKCE verifier, and is single-use", async () => {
    const env = setup({ t: 1_000 });
    const clientId = (await env.register()).body.client_id as string;
    const { verifier, challenge } = pkce();
    const s = await env.startSignIn(clientId, challenge);
    env.server.approve(s.code, OWNER, { autonomous: false });
    const back = new URL(((await env.call("GET", s.location, { cookie: s.cookie })) as Response).headers.get("location") as string);
    const code = back.searchParams.get("code") as string;
    const wrong = await env.tokenCall({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    // A failed attempt spends the code too.
    const again = await env.tokenCall({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier });
    expect(((await again.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("an access token acts as the owner, delegated, with operate scopes; autonomy adds session:approve", async () => {
    const env = setup({ t: 1_000 });
    const { tokens } = await env.signIn();
    expect(tokens.access_token.startsWith(ACCESS_TOKEN_PREFIX)).toBe(true);
    const who = env.server.verifyAccessToken(tokens.access_token);
    expect(who).toMatchObject({ sub: OWNER.sub, delegationDepth: 1, delegatedBy: OWNER.sub, accountId: "acc", projectId: "proj" });
    expect(who.scopes).toContain(SCOPES.SESSION_CREATE);
    expect(who.scopes).not.toContain(SCOPES.SESSION_APPROVE);
    expect(who.scopes).not.toContain(SCOPES.SESSION_DESTROY);
    expect(who.scopes).not.toContain(SCOPES.SETTINGS_WRITE);
    const auto = env.server.verifyAccessToken((await env.signIn({ autonomous: true })).tokens.access_token);
    expect(auto.scopes).toContain(SCOPES.SESSION_APPROVE);
  });

  it("git and unsandboxed are each off unless approved or changed by the owner; read live; unsandboxed goes with autonomy", async () => {
    const env = setup({ t: 1_000 });
    const plain = await env.signIn({ autonomous: true });
    expect(env.server.grants(OWNER)[0]).toMatchObject({ autonomous: true, git: false, unsandboxed: false });
    expect(env.server.verifyAccessToken(plain.tokens.access_token).connection).toEqual({ id: env.server.grants(OWNER)[0]?.id as string, unsandboxed: false });
    const id = env.server.grants(OWNER)[0]?.id as string;
    // The same token, its owner's change in effect at its next use; what isn't named stays.
    expect(env.server.setPermissions(id, OWNER, { unsandboxed: true })).toMatchObject({ ok: true, grant: { git: false, unsandboxed: true } });
    expect(env.server.setPermissions(id, OWNER, { git: true })).toMatchObject({ ok: true, grant: { git: true, unsandboxed: true } });
    expect(env.server.verifyAccessToken(plain.tokens.access_token).connection?.unsandboxed).toBe(true);
    expect(env.server.verifyAccessToken(plain.tokens.access_token).scopes).not.toContain(SCOPES.SETTINGS_WRITE);
    env.server.setPermissions(id, OWNER, { unsandboxed: false });
    expect(env.server.verifyAccessToken(plain.tokens.access_token).connection?.unsandboxed).toBe(false);
    expect(env.audit.filter((a) => a === "mcp.oauth.permissions")).toHaveLength(3);
    // Another owner's, an ended one's and one without autonomy: refused.
    expect(env.server.setPermissions(id, { ...OWNER, sub: "user:else" }, { git: true }).ok).toBe(false);
    expect(env.server.setPermissions(id, { ...OWNER, scopes: [SCOPES.SETTINGS_WRITE] }, { unsandboxed: true }).ok).toBe(false);
    env.server.revoke(id, OWNER);
    expect(env.server.setPermissions(id, OWNER, { git: true }).ok).toBe(false);
    expect(env.server.gitOf(id, OWNER)).toBe("ended");
    await env.signIn();
    const operate = env.server.grants(OWNER)[0]?.id as string;
    expect(env.server.setPermissions(operate, OWNER, { unsandboxed: true })).toMatchObject({ ok: false, error: expect.stringContaining("goes with autonomy") });
    const clientId = (await env.register()).body.client_id as string;
    const s = await env.startSignIn(clientId, pkce().challenge);
    expect(env.server.approve(s.code, OWNER, { autonomous: false, unsandboxed: true })).toMatchObject({ ok: false });
    // The refusal didn't spend the sign-in.
    expect(env.server.approve(s.code, OWNER, { autonomous: true, git: true, unsandboxed: true })).toMatchObject({ ok: true, grant: { git: true, unsandboxed: true } });
  });

  it("connections of a daemon from before these permissions gain neither on upgrade", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE mcp_oauth_grants (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_sub TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL,
      scopes TEXT NOT NULL, autonomous INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`);
    db.exec("INSERT INTO mcp_oauth_grants (id, account_id, project_id, owner_sub, client_id, client_name, scopes, autonomous, created_at) VALUES ('g', 'acc', 'proj', 'user:owner', 'c', 'Claude', '[]', 1, 1000)");
    new McpOAuthStore(db);
    const store = new McpOAuthStore(db); // opened twice: the columns are added once
    expect(store.grant("g")).toMatchObject({ autonomous: 1, git: 0, unsandboxed: 0 });
  });

  it("expires, rotates on refresh, and a refresh token used twice revokes the connection", async () => {
    const now = { t: 1_000 };
    const env = setup(now);
    const { clientId, tokens } = await env.signIn();
    now.t += 61 * 60_000;
    expect(() => env.server.verifyAccessToken(tokens.access_token)).toThrow();
    const r1 = (await (await env.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).json()) as { access_token: string; refresh_token: string };
    expect(env.server.verifyAccessToken(r1.access_token).sub).toBe(OWNER.sub);
    // The old refresh token again, past a retry's grace: a copy is out there. Everything stops.
    now.t += 11_000;
    const reuse = await env.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    expect(reuse.status).toBe(400);
    expect(() => env.server.verifyAccessToken(r1.access_token)).toThrow();
    expect(env.audit).toContain("mcp.oauth.refresh_reuse");
  });

  it("a refresh retried within seconds is refused without ending the connection; it needs the client id", async () => {
    const now = { t: 1_000 };
    const env = setup(now);
    const { clientId, tokens } = await env.signIn();
    expect((await env.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(400);
    const r1 = (await (await env.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).json()) as { access_token: string };
    now.t += 3_000;
    expect((await env.tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).status).toBe(400);
    expect(env.server.verifyAccessToken(r1.access_token).sub).toBe(OWNER.sub);
    expect(env.audit).toContain("mcp.oauth.refresh_retry");
    expect(env.audit).not.toContain("mcp.oauth.refresh_reuse");
  });

  it("a connection ends grantDays after its approval, however often it refreshed", async () => {
    const now = { t: 1_000 };
    const env = setup(now);
    const { clientId, tokens } = await env.signIn();
    let refresh = tokens.refresh_token;
    for (let day = 0; day < 3; day++) {
      now.t += 29 * 86_400_000;
      const r = (await (await env.tokenCall({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId })).json()) as { refresh_token: string };
      refresh = r.refresh_token;
    }
    expect(env.server.grants(OWNER)).toHaveLength(1);
    now.t += 4 * 86_400_000; // 91 days
    const late = await env.tokenCall({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(late.status).toBe(400);
    // An ended connection isn't listed as one.
    expect(env.server.grants(OWNER)).toEqual([]);
  });

  it("revoked by its owner: its tokens stop at once; another owner can't revoke it", async () => {
    const env = setup({ t: 1_000 });
    const { tokens } = await env.signIn();
    const [grant] = env.server.grants(OWNER);
    expect(env.server.revoke(grant?.id as string, { ...OWNER, sub: "user:someone-else" })).toBe(false);
    expect(env.server.revoke(grant?.id as string, OWNER)).toBe(true);
    expect(() => env.server.verifyAccessToken(tokens.access_token)).toThrow();
    expect(env.server.grants(OWNER)).toEqual([]);
  });

  it("the control verifier routes only this daemon's tokens here; everything else goes to the daemon's verifier", async () => {
    const env = setup({ t: 1_000 });
    const { tokens } = await env.signIn();
    const seen: string[] = [];
    const inner: TokenVerifier = {
      mode: "local",
      verify: async (t) => {
        seen.push(t);
        return OWNER;
      },
    };
    const v = new ControlTokenVerifier(inner, env.server);
    expect((await v.verify(tokens.access_token)).delegationDepth).toBe(1);
    expect(seen).toEqual([]);
    expect((await v.verify("some-jwt")).delegationDepth).toBe(0);
    expect(seen).toEqual(["some-jwt"]);
    // A refresh token is never an access token here.
    await v.verify(tokens.refresh_token);
    expect(seen).toEqual(["some-jwt", tokens.refresh_token]);
  });
});

describe("a claude.ai connector's whole sign-in, against a real daemon", () => {
  const localToken = mintLocalToken();
  let dir: string;
  let daemon: DaemonServer;
  let base: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "codeoid-mcp-oauth-"));
    const mcpControl: McpControlConfig = {
      enabled: true,
      allowActions: true,
      requireDelegated: false,
      allowedOrigins: [],
      maxWaitSeconds: 5,
      oauth: { enabled: true, publicUrl: "http://127.0.0.1:1", redirectUris: [], accessTokenMinutes: 60, refreshTokenDays: 30, grantDays: 90 },
    };
    daemon = new DaemonServer({
      port: 0,
      host: "127.0.0.1",
      dbPath: join(dir, "d.db"),
      transcriptDir: join(dir, "transcripts"),
      auth: { baseUrl: "http://127.0.0.1:1/unreachable-issuer" },
      localMode: { token: localToken },
      mcpControl,
    });
    await daemon.start();
    base = `http://127.0.0.1:${daemon.port}`;
  });

  afterAll(async () => {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const control = (token: string | undefined, method: string, params?: unknown) =>
    fetch(`${base}${CONTROL_MCP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });

  it("discovers, registers, waits for the owner, gets a token, and drives a session with it", async () => {
    // 1. Unauthenticated: the 401 says where the metadata is.
    const first = await control(undefined, "tools/list");
    expect(first.status).toBe(401);
    expect(first.headers.get("www-authenticate")).toContain(`resource_metadata="http://127.0.0.1:1/.well-known/oauth-protected-resource${CONTROL_MCP_PATH}"`);
    // 2. Metadata, then registration.
    const as = (await (await fetch(`${base}${OAUTH_PATHS.serverMetadata}`)).json()) as { registration_endpoint: string };
    expect(as.registration_endpoint).toBe(`http://127.0.0.1:1${OAUTH_PATHS.register}`);
    const reg = (await (
      await fetch(`${base}${OAUTH_PATHS.register}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }) })
    ).json()) as { client_id: string };
    // 3. Sign-in: the page shows a code.
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
    const start = await fetch(`${base}${OAUTH_PATHS.authorize}?${q}`, { redirect: "manual" });
    const cookie = (start.headers.get("set-cookie") as string).split(";")[0] as string;
    const waitUrl = `${base}${start.headers.get("location")}`;
    const code = /class="code">([A-Z0-9-]+)</.exec(await (await fetch(waitUrl, { headers: { cookie } })).text())?.[1] as string;
    // 4. The owner approves, over the ordinary protocol, as the CLI does.
    const sink = { id: "t", send: () => {}, auth: OWNER, capabilities: [] } as never;
    const listed = await daemon.manager.handle({ type: "mcp.connections.list", id: "l1" }, OWNER, sink);
    expect(listed).toMatchObject({ type: "mcp.connections.list.result", enabled: true, pending: [{ clientName: "Claude" }] });
    expect(JSON.stringify(listed)).not.toContain(code);
    // A delegated token can't approve.
    const delegated = await daemon.manager.handle({ type: "mcp.connections.approve", id: "a0", code }, { ...OWNER, delegationDepth: 1, delegatedBy: OWNER.sub }, sink);
    expect(delegated).toMatchObject({ type: "response.error", code: "forbidden" });
    const approved = await daemon.manager.handle({ type: "mcp.connections.approve", id: "a1", code, autonomous: true }, OWNER, sink);
    expect(approved).toMatchObject({ type: "mcp.connections.approve.result", connection: { autonomous: true } });
    // 5. The page sends claude.ai back with a code; the code becomes tokens.
    const back = new URL((await fetch(waitUrl, { headers: { cookie }, redirect: "manual" })).headers.get("location") as string);
    const tok = (await (
      await fetch(`${base}${OAUTH_PATHS.token}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code") as string, redirect_uri: CALLBACK, client_id: reg.client_id, code_verifier: verifier }),
      })
    ).json()) as { access_token: string };
    // 6. The token drives /mcp/control: its tools, a session made, the workdir listed.
    const tools = ((await (await control(tok.access_token, "tools/list")).json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["create_session", "send_message", "list_workdirs"]));
    expect(tools).not.toContain("destroy_session");
    const work = mkdtempSync(join(dir, "work-"));
    const made = (await (await control(tok.access_token, "tools/call", { name: "create_session", arguments: { name: "from-duet", workdir: work } })).json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(made.result.content[0]?.text as string).session.name).toBe("from-duet");
    const dirs = (await (await control(tok.access_token, "tools/call", { name: "list_workdirs", arguments: {} })).json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(dirs.result.content[0]?.text as string).workdirs[0].workdir).toBe(work);
    // 7. The WebSocket never accepts it.
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
    const reply = await new Promise<string>((done) => {
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: tok.access_token, client: "t" }));
      ws.onmessage = (e) => done(String(e.data));
      ws.onclose = () => done("closed");
      setTimeout(() => done("timeout"), 3000);
    });
    expect(reply).not.toContain("auth.ok");
    ws.close();
    // 8. Revoked: refused at once.
    const id = (approved as { connection: { id: string } }).connection.id;
    expect(await daemon.manager.handle({ type: "mcp.connections.revoke", id: "r1", connectionId: id }, OWNER, sink)).toMatchObject({ type: "response.ok" });
    expect((await control(tok.access_token, "tools/list")).status).toBe(401);
  });
});
