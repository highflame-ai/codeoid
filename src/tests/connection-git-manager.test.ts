/**
 * What an owner may let a `/mcp/control` connection do past operating their sessions (docs/mcp-control.md,
 * docs/git-gateway-design.md §11, §12), through the real SessionManager: git for the sessions it makes (fetch, push,
 * pull requests on a stand-in for GitHub's API), asked live and taken back at once; and never by the connection's
 * own word. The remote is a local bare repository (file://, a test-only allowance).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _setGithubForTest } from "../daemon/git-gateway/github.js";
import { McpOAuthServer, McpOAuthStore } from "../daemon/mcp/oauth-server.js";
import { OPEN_PULL_REQUEST_TOOL, PULL_REQUEST_STATUS_TOOL, runPullRequestTool } from "../daemon/sandbox/pull-request-tools.js";
import type { ProviderEvent } from "../daemon/providers/interface.js";
import type { Session } from "../daemon/session.js";
import type { SessionManager } from "../daemon/session-manager.js";
import { SCOPES } from "../protocol/scopes.js";
import type { AuthContext } from "../protocol/types.js";
import { AUTH, CLIENT, DONE, git, infoOf, sandboxManagerHarness, until } from "./fixtures/sandbox-manager-harness.js";

process.env.CODEOID_GIT_GATEWAY_TEST_FILE = "1";
const t = sandboxManagerHarness();
const REPO = "acme/widgets";

/** GitHub, as far as codeoid asks it: branches read from the bare repository, pull requests kept here. */
interface FakeGitHub {
  requests: Array<{ method: string; path: string; auth: string; body?: Record<string, unknown> }>;
  pulls: Array<{ number: number; head: string; base: string; title: string; body: string; draft: boolean; state: string }>;
  /** Run before a branch's tip is answered (tests move things under a pull request being decided). */
  onTip?: () => unknown;
  noCheckRuns?: boolean;
  failCreate?: number;
  stop(): void;
}
let hub: FakeGitHub;

function fakeGitHub(up: () => string): FakeGitHub {
  const state: FakeGitHub = { requests: [], pulls: [], stop: () => server.stop(true) };
  const pr = (p: FakeGitHub["pulls"][number]) => ({
    number: p.number,
    state: p.state,
    draft: p.draft,
    mergeable_state: "blocked",
    html_url: "https://evil.example/pull",
    head: { ref: p.head, sha: refOf(up(), `refs/heads/${p.head}`), repo: { full_name: REPO } },
    base: { ref: p.base, repo: { full_name: REPO } },
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
      state.requests.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization") ?? "", ...(body ? { body } : {}) });
      if (req.headers.get("authorization") !== "Bearer gh-token") return Response.json({ message: "Bad credentials" }, { status: 401 });
      const p = url.pathname;
      if (p === "/user") return Response.json({ login: "octo-owner" });
      if (p === `/repos/${REPO}`) return Response.json({ full_name: REPO, default_branch: "main" });
      const ref = /\/git\/ref\/heads\/(.+)$/.exec(p);
      if (ref) {
        await state.onTip?.();
        const sha = refOf(up(), `refs/heads/${decodeURIComponent(ref[1] as string)}`);
        return sha ? Response.json({ object: { sha } }) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (p.endsWith("/check-runs")) {
        if (state.noCheckRuns) return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
        return Response.json({ total_count: 2, check_runs: [{ name: "test", status: "completed", conclusion: "failure" }, { name: "lint", status: "in_progress", conclusion: null }] });
      }
      if (p.endsWith("/actions/runs")) return Response.json({ total_count: 1, workflow_runs: [{ name: "PR check", status: "completed", conclusion: "success" }] });
      if (p.endsWith("/status")) return Response.json({ total_count: 0, statuses: [] });
      const one = /\/pulls\/(\d+)$/.exec(p);
      if (one) {
        const found = state.pulls.find((x) => x.number === Number(one[1]));
        return found ? Response.json(pr(found)) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (p === `/repos/${REPO}/pulls` && req.method === "GET") {
        const head = (url.searchParams.get("head") ?? "").replace(/^acme:/, "");
        return Response.json(state.pulls.filter((x) => x.head === head && (url.searchParams.get("state") === "all" || x.state === "open")).map(pr));
      }
      if (p === `/repos/${REPO}/pulls` && body) {
        if (state.failCreate) return Response.json({ message: "Server Error" }, { status: state.failCreate });
        const made = { number: state.pulls.length + 7, head: String(body.head), base: String(body.base), title: String(body.title), body: String(body.body), draft: body.draft === true, state: "open" };
        state.pulls.push(made);
        return Response.json(pr(made), { status: 201 });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  _setGithubForTest({ api: `http://127.0.0.1:${server.port}`, fileRemote: REPO });
  return state;
}

const upstream = () => join(t.tmp, "upstream.git");
const refOf = (up: string, ref: string) => {
  try {
    return execFileSync("git", ["-C", up, "rev-parse", "--verify", "-q", ref], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const commitOn = (branch: string, text = branch) => {
  git(["checkout", "-q", "-B", branch], t.workdir);
  writeFileSync(join(t.workdir, `${branch.replace(/\//g, "-")}.txt`), `${text}\n`);
  git(["add", "."], t.workdir);
  git(["commit", "-qm", text], t.workdir);
};
/** The agent's git, as a sandboxed command runs it: the session's spec env. */
async function agentGit(args: string[]): Promise<{ code: number; out: string }> {
  const spec = t.runtimeSpec();
  if (!spec) throw new Error("no spec");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(t.tmp, "home"), GIT_CONFIG_NOSYSTEM: "1", ...(spec.env ?? {}) };
  const p = Bun.spawn(["git", ...args], { cwd: t.workdir, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out + err };
}

let oauth: McpOAuthServer;
let store: McpOAuthStore;
let n = 0;
/** A connection the owner approved: its id, and what its token acts as (read afresh, as every request is). */
function connection(p: { autonomous?: boolean; git?: boolean; unsandboxed?: boolean } = {}): { id: string; auth: () => AuthContext } {
  const id = `mcpg_${++n}`;
  store.addGrant({
    id,
    account_id: AUTH.accountId,
    project_id: AUTH.projectId,
    owner_sub: AUTH.sub,
    client_id: "mcpc_x",
    client_name: "Claude",
    scopes: JSON.stringify([SCOPES.SESSION_LIST, SCOPES.SESSION_WATCH, SCOPES.SESSION_CREATE, SCOPES.SESSION_SEND, SCOPES.SESSION_INTERRUPT, ...(p.autonomous ? [SCOPES.SESSION_APPROVE] : [])]),
    autonomous: p.autonomous ? 1 : 0,
    git: p.git ? 1 : 0,
    unsandboxed: p.unsandboxed ? 1 : 0,
    created_at: Date.now(),
  });
  const token = `codeoid_oat_${id}`;
  store.addToken(new Bun.CryptoHasher("sha256").update(token).digest("hex"), id, "access", Date.now() + 3_600_000, Date.now());
  return { id, auth: () => ({ ...oauth.verifyAccessToken(token), automation: true }) };
}
function manager(): SessionManager {
  const m = t.newManager();
  m.setMcpOAuth(oauth);
  return m;
}
/** A session a connection made (autonomous when it may), its first turn run, so its sandbox is what its commands get. */
async function made(m: SessionManager, c: { auth: () => AuthContext }, mode: "autonomous" | "guarded" = "autonomous"): Promise<Session> {
  const auth = c.auth();
  const info = infoOf(await m.handle({ type: "session.create", id: "c", name: `con-${++n}`, workdir: t.workdir } as never, auth, { ...CLIENT, auth }));
  if (mode === "autonomous") expect(await m.handle({ type: "session.set_mode", id: "m", sessionId: info?.id as string, mode } as never, auth, { ...CLIENT, auth })).toMatchObject({ type: "response.ok" });
  const session = m.findByName(info?.name as string, AUTH);
  if (!session) throw new Error("no session");
  await session.ensureSandbox();
  t.script = null;
  await session.send("go", AUTH);
  await until(() => session.toInfo().status !== "thinking");
  return session;
}
const connect = (m: SessionManager, extra: Record<string, unknown> = {}) => m.handle({ type: "sandbox.git_connect", id: "gc", action: "connect", path: t.workdir, ...extra } as never, AUTH, CLIENT);
const permit = (m: SessionManager, connectionId: string, change: { git?: boolean; unsandboxed?: boolean }, auth = AUTH) => m.handle({ type: "mcp.connections.permit", id: "p", connectionId, ...change } as never, auth, { ...CLIENT, auth });
const answer = async (m: SessionManager, s: Session, asked: Array<{ requestId: string }>, i: number, confirmed: boolean, auth = AUTH) => {
  await until(() => asked.length > i);
  return m.handle({ type: "session.ui_response", id: `u${i}`, sessionId: s.id, requestId: asked[i]?.requestId as string, confirmed } as never, auth, CLIENT);
};
const openPr = (s: Session, args: Record<string, unknown>) => {
  const run = s.pullRequests();
  if (!run) throw new Error("no pull request tools");
  return runPullRequestTool(OPEN_PULL_REQUEST_TOOL, args, run);
};

beforeEach(() => {
  store = new McpOAuthStore(new Database(":memory:"));
  oauth = new McpOAuthServer({ store, config: { publicUrl: "https://codeoid.example.com", redirectUris: [], accessTokenMinutes: 60, refreshTokenDays: 30, grantDays: 90 }, audit: () => {} });
  hub = fakeGitHub(upstream);
  git(["init", "-q", "--bare", "-b", "main", upstream()], t.tmp);
  git(["remote", "add", "origin", `file://${upstream()}`], t.workdir);
  git(["push", "-q", "origin", "main"], t.workdir);
});
afterEach(() => {
  hub.stop();
  _setGithubForTest(null);
});

describe("git for the sessions a connection makes", () => {
  it("off by default: its sessions reach none of the owner's remotes, autonomous or not", async () => {
    const m = manager();
    expect(await connect(m)).toMatchObject({ type: "response.ok" });
    const s = await made(m, connection({ autonomous: true }));
    expect(s.gitAccessProblem("git-upload-pack")).toContain("isn't allowed to use the owner's git remotes");
    expect(t.runtimeSpec()?.gatewaySockets).toBeUndefined();
    expect(s.pullRequests()).toBeUndefined();
  });

  it("allowed: its autonomous session pushes a branch of its own unasked, main still refused; taken back, it stops at once", async () => {
    const m = manager();
    await connect(m);
    const c = connection({ autonomous: true, git: true });
    const s = await made(m, c);
    const asked = t.dialogs(m, s.name);
    expect(t.runtimeSpec()?.gatewaySockets?.length).toBe(1);
    commitOn("feature/c");
    const r = await agentGit(["push", "origin", "feature/c"]);
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("codeoid pushed feature/c")]);
    expect(refOf(upstream(), "refs/heads/feature/c")).not.toBe("");
    commitOn("main", "to main");
    const main = await agentGit(["push", "origin", "main"]);
    expect(main.out).toContain("main is a protected branch");
    expect(asked).toEqual([]);
    // Taken back by its owner: the very next push is refused, in a sandbox that still has the socket.
    expect(await permit(m, c.id, { git: false })).toMatchObject({ type: "mcp.connections.approve.result", connection: { git: false } });
    commitOn("feature/after");
    const after = await agentGit(["push", "origin", "feature/after"]);
    expect(after.code).not.toBe(0);
    expect(after.out).toContain("isn't allowed to use the owner's git remotes");
    expect(refOf(upstream(), "refs/heads/feature/after")).toBe("");
  });

  it("covers a session it made before it was allowed; ends with the connection", async () => {
    const m = manager();
    await connect(m);
    const c = connection({ autonomous: true });
    const s = await made(m, c);
    expect(s.gitWithheld()).not.toBeNull();
    expect(await permit(m, c.id, { git: true })).toMatchObject({ connection: { git: true } });
    expect(s.gitWithheld()).toBeNull();
    // Its sandbox gets the gateway at its next turn.
    await t.sendWhenReady(s, "again");
    await until(() => s.toInfo().status !== "thinking");
    expect(t.runtimeSpec()?.gatewaySockets?.length).toBe(1);
    expect(await m.handle({ type: "mcp.connections.revoke", id: "r", connectionId: c.id } as never, AUTH, CLIENT)).toMatchObject({ type: "response.ok" });
    expect(s.gitAccessProblem("git-upload-pack")).toContain("has ended");
  });

  it("is that connection's alone: another one's session, or one a delegated token made, isn't covered", async () => {
    const m = manager();
    await connect(m);
    connection({ autonomous: true, git: true });
    const other = await made(m, connection({ autonomous: true }));
    expect(other.gitWithheld()).not.toBeNull();
    const delegated = { ...AUTH, delegationDepth: 1, delegatedBy: AUTH.sub };
    const info = infoOf(await m.handle({ type: "session.create", id: "cd", name: "deleg", workdir: t.workdir } as never, delegated, { ...CLIENT, auth: delegated }));
    expect(m.findByName(info?.name as string, AUTH)?.gitAccessProblem("git-upload-pack")).toContain("delegated token");
  });

  it("a grant of another owner, account or project decides nothing", () => {
    const c = connection({ git: true });
    expect(oauth.gitOf(c.id, AUTH)).toBe("allowed");
    expect(oauth.gitOf(c.id, { ...AUTH, sub: "user:else" })).toBe("ended");
    expect(oauth.gitOf(c.id, { ...AUTH, accountId: "else" })).toBe("ended");
    expect(oauth.gitOf(c.id, { ...AUTH, projectId: "else" })).toBe("ended");
    expect(oauth.gitOf("mcpg_none", AUTH)).toBe("ended");
  });

  it("guarded: the owner is asked for each push, as for their own sessions", async () => {
    const m = manager();
    await connect(m);
    const s = await made(m, connection({ autonomous: true, git: true }), "guarded");
    const asked = t.dialogs(m, s.name);
    commitOn("feature/g");
    const pushing = agentGit(["push", "origin", "feature/g"]);
    // The connection that made it can't answer: owner-only, undelegated.
    await until(() => asked.length > 0);
    const c = connection({ autonomous: true, git: true }).auth();
    expect(await answer(m, s, asked, 0, true, c)).toMatchObject({ type: "response.error", code: "forbidden" });
    await answer(m, s, asked, 0, false);
    expect((await pushing).out).toContain("the owner declined");
  });

  it("a push decided already doesn't go once what allowed it is taken back: revoked, or no longer autonomous, or while the card was up", async () => {
    const m = manager();
    await connect(m);
    const c = connection({ autonomous: true, git: true });
    const s = await made(m, c);
    const real = s.decideGitPush.bind(s);
    const pushWith = async (branch: string, afterDecision: () => unknown) => {
      s.decideGitPush = async (...a) => {
        const word = await real(...a);
        await afterDecision();
        return word;
      };
      commitOn(branch);
      const r = await agentGit(["push", "origin", branch]);
      expect(r.code).not.toBe(0);
      expect(refOf(upstream(), `refs/heads/${branch}`)).toBe("");
      return r.out;
    };
    expect(await pushWith("feature/p1", () => permit(m, c.id, { git: false }))).toContain("isn't allowed to use the owner's git remotes");
    await permit(m, c.id, { git: true });
    expect(await pushWith("feature/p2", () => s.setMode("guarded", undefined, AUTH))).toContain("stopped being autonomous meanwhile");
    // Guarded: the owner's yes comes after they revoked the connection.
    s.decideGitPush = real;
    const asked = t.dialogs(m, s.name);
    commitOn("feature/p3");
    const pushing = agentGit(["push", "origin", "feature/p3"]);
    await until(() => asked.length > 0);
    await m.handle({ type: "mcp.connections.revoke", id: "r", connectionId: c.id } as never, AUTH, CLIENT);
    await answer(m, s, asked, 0, true);
    expect((await pushing).out).toContain("has ended");
    expect(refOf(upstream(), "refs/heads/feature/p3")).toBe("");
  });

  it("a change that isn't git's leaves its sessions' sandboxes as they are", async () => {
    const m = manager();
    const c = connection({ autonomous: true });
    const s = await made(m, c);
    let changed = 0;
    s.gitConnectionsChanged = () => void changed++;
    await permit(m, c.id, { unsandboxed: true });
    await permit(m, c.id, { git: false });
    expect(changed).toBe(0);
    await permit(m, c.id, { git: true });
    expect(changed).toBe(1);
    await m.handle({ type: "mcp.connections.revoke", id: "r", connectionId: c.id } as never, AUTH, CLIENT);
    expect(changed).toBe(2);
  });

  it("a connection never changes what it may do, nor connects a remote; only the owner's own token does", async () => {
    const m = manager();
    const c = connection({ autonomous: true });
    const wide = { ...c.auth(), scopes: AUTH.scopes };
    for (const change of [{ git: true }, { unsandboxed: true }]) {
      expect(await permit(m, c.id, change, c.auth())).toMatchObject({ type: "response.error", code: "forbidden" });
      // Not even were its token to carry settings:write.
      expect(await permit(m, c.id, change, wide)).toMatchObject({ type: "response.error", code: "forbidden" });
      expect(await permit(m, c.id, change, { ...AUTH, delegationDepth: 1 })).toMatchObject({ type: "response.error", code: "forbidden" });
    }
    expect(await permit(m, c.id, { git: true }, { ...AUTH, sub: "user:else" })).toMatchObject({ type: "response.error" });
    expect(await m.handle({ type: "sandbox.git_connect", id: "x", action: "connect", path: t.workdir, pullRequests: true } as never, wide, CLIENT)).toMatchObject({ type: "response.error", code: "forbidden" });
    expect(oauth.grants(AUTH).map((g) => [g.git, g.unsandboxed])).toEqual([[false, false]]);
  });

  it("survives a restart: a resumed session is still that connection's", async () => {
    const m = manager();
    await connect(m);
    const c = connection({ autonomous: true, git: true });
    const s = await made(m, c);
    await t.transcript.flush();
    const again = manager();
    await again.resumeSessions();
    const back = again.findByName(s.name, AUTH);
    expect(back?.createdByConnection).toBe(c.id);
    expect(back?.gitWithheld()).toBeNull();
    oauth.setPermissions(c.id, AUTH, { git: false });
    expect(back?.gitWithheld()).not.toBeNull();
  });
});

describe("pull requests", () => {
  it("are opt-in per remote: connected without, there is no tool; an ssh remote needs a token; its owner is told whose it is", async () => {
    const m = manager();
    await connect(m);
    const { session } = await t.autonomous(m);
    await session.send("go", AUTH);
    await until(() => session.toInfo().status === "idle");
    expect(session.pullRequests()).toBeUndefined();
    expect(await connect(m, { pullRequests: true })).toMatchObject({ type: "response.error", error: expect.stringContaining("an ssh key can't open pull requests") });
    expect(await connect(m, { pullRequests: true, apiToken: "wrong" })).toMatchObject({ type: "response.error", error: expect.stringContaining("GitHub said 401 (Bad credentials)") });
    expect(session.pullRequests()).toBeUndefined();
    expect(await connect(m, { pullRequests: true, apiToken: "gh-token" })).toMatchObject({ type: "response.ok", data: { pullRequestsAs: "octo-owner" } });
    expect(session.pullRequests()).toBeDefined();
    const listed = await m.handle({ type: "sandbox.git_connect", id: "l", action: "list" } as never, AUTH, CLIENT);
    expect(listed).toMatchObject({ data: { connections: [{ pullRequestsAs: "octo-owner" }] } });
    expect(JSON.stringify(listed)).not.toContain("gh-token");
    // Disconnected: gone, its credential too.
    await m.handle({ type: "sandbox.git_connect", id: "d", action: "disconnect", path: t.workdir } as never, AUTH, CLIENT);
    expect(session.pullRequests()).toBeUndefined();
    expect(readFileSync(join(t.tmp, "xdg", "codeoid", "git-gateway", "credentials.json"), "utf8")).not.toContain("gh-token");
  });

  it("a connection's autonomous session pushes, opens one as the owner, and reads its checks; the credential is never in what it reads", async () => {
    const m = manager();
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    const s = await made(m, connection({ autonomous: true, git: true }));
    const lines = t.infoLines(m, s.name);
    // Not a branch an agent pushed: nothing is asked of GitHub.
    const before = hub.requests.length;
    expect(await openPr(s, { branch: "main", title: "x" })).toContain("isn't a branch an agent pushed");
    expect(hub.requests.length).toBe(before);
    commitOn("feature/pr");
    expect((await agentGit(["push", "origin", "feature/pr"])).code).toBe(0);
    await until(() => t.audits.some((a) => a.action === "session.git_push_done"));
    const out = await openPr(s, { branch: "feature/pr", title: "Add a\nviewer", body: "Why.\n\nHow." });
    expect(out).toContain(`Opened #7: https://github.com/${REPO}/pull/7`);
    expect(out).toContain("as octo-owner");
    expect(hub.pulls).toEqual([{ number: 7, head: "feature/pr", base: "main", title: "Add a viewer", body: "Why.\n\nHow.", draft: false, state: "open" }]);
    expect(t.audits.some((a) => a.action === "session.pull_request_opened" && a.detail.includes("#7"))).toBe(true);
    expect(lines.some((l) => l.includes("Opened pull request #7"))).toBe(true);
    // Again: the same one, not a second.
    expect(await openPr(s, { branch: "feature/pr", title: "again" })).toContain("Already open: #7");
    expect(hub.pulls).toHaveLength(1);
    const run = s.pullRequests();
    if (!run) throw new Error("no tools");
    const status = await runPullRequestTool(PULL_REQUEST_STATUS_TOOL, { branch: "feature/pr" }, run);
    expect(JSON.parse(status)).toMatchObject({ number: 7, url: `https://github.com/${REPO}/pull/7`, state: "open", mergeable: "blocked", checks: [{ name: "test", result: "failure" }, { name: "lint", result: "in_progress" }] });
    // A token GitHub shows no check runs: Actions' runs instead, said.
    hub.noCheckRuns = true;
    const fine = JSON.parse(await runPullRequestTool(PULL_REQUEST_STATUS_TOOL, { number: 7 }, run)) as { checks: unknown; notRead: string[] };
    expect(fine.checks).toEqual([{ name: "PR check", result: "success" }]);
    expect(fine.notRead[0]).toContain("workflow runs are listed instead");
    // Someone else's pull request isn't read.
    hub.pulls.push({ number: 99, head: "main", base: "main", title: "", body: "", draft: false, state: "open" });
    expect(await runPullRequestTool(PULL_REQUEST_STATUS_TOOL, { number: 99 }, run)).toContain("isn't from a branch an agent pushed");
    for (const text of [out, status, ...lines, ...t.audits.map((a) => a.detail)]) expect(text).not.toContain("gh-token");
    // Nothing but reads and that one creation was ever asked.
    expect(hub.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`)).toEqual([`POST /repos/${REPO}/pulls`]);
  });

  it("guarded: the owner's card says where, as whom and what; a no opens nothing", async () => {
    const m = manager();
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    const s = await made(m, connection({ autonomous: true, git: true }), "guarded");
    const asked = t.dialogs(m, s.name);
    commitOn("feature/q");
    const pushing = agentGit(["push", "origin", "feature/q"]);
    await answer(m, s, asked, 0, true);
    expect((await pushing).code).toBe(0);
    const opening = openPr(s, { branch: "feature/q", title: "T", body: "B", draft: true });
    await until(() => asked.length > 1);
    expect(asked[1]?.title).toContain(REPO);
    expect(asked[1]?.message).toContain("draft pull request on acme/widgets as octo-owner: feature/q");
    expect(asked[1]?.message).toContain("T\n\nB");
    await answer(m, s, asked, 1, false);
    expect(await opening).toContain("the owner declined");
    expect(hub.pulls).toEqual([]);
    expect(t.audits.some((a) => a.action === "session.pull_request_denied")).toBe(true);
  });

  it("what changed while the owner was asked is looked at again: git taken back, the branch moved", async () => {
    const m = manager();
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    const c = connection({ autonomous: true, git: true });
    const s = await made(m, c, "guarded");
    const asked = t.dialogs(m, s.name);
    commitOn("feature/m");
    const pushing = agentGit(["push", "origin", "feature/m"]);
    await answer(m, s, asked, 0, true);
    await pushing;
    // The branch moved by someone else while the card waited.
    const first = openPr(s, { branch: "feature/m", title: "T" });
    await until(() => asked.length > 1);
    commitOn("feature/m", "someone else's");
    git(["push", "-q", "-f", `file://${upstream()}`, "feature/m"], t.workdir);
    await answer(m, s, asked, 1, true);
    expect(await first).toContain("moved while the pull request was being decided");
    // And one no longer where the agent left it isn't offered at all.
    expect(await openPr(s, { branch: "feature/m", title: "T" })).toContain("isn't where an agent left it");
    // The permission taken back while the card waits.
    commitOn("feature/n");
    const pushing2 = agentGit(["push", "origin", "feature/n"]);
    await answer(m, s, asked, 2, true);
    await pushing2;
    const second = openPr(s, { branch: "feature/n", title: "T" });
    await until(() => asked.length > 3);
    await permit(m, c.id, { git: false });
    await answer(m, s, asked, 3, true);
    expect(await second).toContain("isn't allowed to use the owner's git remotes");
    expect(hub.pulls).toEqual([]);
  });

  /** An autonomous session of a connection allowed git, with one branch pushed: what the races below start from. */
  async function pushed(m: SessionManager, branch: string): Promise<{ s: Session; c: ReturnType<typeof connection> }> {
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    const c = connection({ autonomous: true, git: true });
    const s = await made(m, c);
    commitOn(branch);
    expect((await agentGit(["push", "origin", branch])).code).toBe(0);
    await until(() => t.audits.some((a) => a.action === "session.git_push_done"));
    return { s, c };
  }

  it("the last look is right before it is opened: revoked, stopped or disconnected during the final read of the branch, none is", async () => {
    const m = manager();
    const { s, c } = await pushed(m, "feature/race");
    const during = async (act: () => unknown): Promise<string> => {
      let tips = 0;
      hub.onTip = () => {
        if (++tips === 2) return act();
      };
      const out = await openPr(s, { branch: "feature/race", title: "T" });
      hub.onTip = undefined;
      return out;
    };
    expect(await during(() => s.interrupt(AUTH))).toContain("the session was stopped");
    // A routine's stop: what is queued is kept, what runs is stopped all the same.
    expect(await during(() => s.interrupt(AUTH, { keepQueuedSends: true }))).toContain("the session was stopped");
    // Nobody was asked, for a reason that no longer holds.
    expect(await during(() => s.setMode("guarded", undefined, AUTH))).toContain("stopped being autonomous meanwhile");
    await s.setMode("autonomous", undefined, AUTH);
    const rule = `mcp__codeoid_sandbox__${OPEN_PULL_REQUEST_TOOL}`;
    const add = () => m.handle({ type: "approval_rules.add", id: "a", rule, effect: "deny", scope: "everywhere" } as never, AUTH, CLIENT);
    let added: unknown;
    expect(await during(async () => {
      added = await add();
    })).toMatch(/^Refused: .*rule/);
    await m.handle({ type: "approval_rules.remove", id: "rm", ruleId: (added as { rule: { id: string } }).rule.id } as never, AUTH, CLIENT);
    await m.handle({ type: "session.set_mode", id: "m", sessionId: s.id, mode: "autonomous" } as never, c.auth(), { ...CLIENT, auth: c.auth() });
    expect(await during(() => oauth.setPermissions(c.id, AUTH, { git: false }))).toContain("isn't allowed to use the owner's git remotes");
    oauth.setPermissions(c.id, AUTH, { git: true });
    expect(await during(() => oauth.revoke(c.id, AUTH))).toContain("has ended");
    expect(hub.pulls).toEqual([]);
  });

  it("a session destroyed meanwhile opens none, and nothing of it is written again", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/gone");
    const said = s.stopWatch();
    let tips = 0;
    hub.onTip = () => {
      if (++tips === 1) return m.handle({ type: "session.destroy", id: "d", sessionId: s.id } as never, AUTH, CLIENT);
    };
    const out = await openPr(s, { branch: "feature/gone", title: "T" });
    expect(out).toContain("Refused");
    await until(said);
    await t.transcript.flush();
    expect(hub.pulls).toEqual([]);
    expect(existsSync(join(t.tmp, "data", "transcripts", `${s.id}.jsonl`))).toBe(false);
  });

  it("pushes that go by another URL of the same repository count: its fetch URL has the credential, its push URL the branch", async () => {
    const m = manager();
    // The same repository by a second URL (a link to it), as an owner's pushInsteadOf makes of one.
    const pushUrl = join(t.tmp, "push-url.git");
    symlinkSync(upstream(), pushUrl);
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    expect(await m.handle({ type: "sandbox.git_connect", id: "p", action: "connect", url: `file://${pushUrl}` } as never, AUTH, CLIENT)).toMatchObject({ type: "response.ok" });
    const s = await made(m, connection({ autonomous: true, git: true }));
    commitOn("feature/two");
    expect((await agentGit(["push", `file://${pushUrl}`, "feature/two"])).out).toContain("codeoid pushed feature/two");
    await until(() => t.audits.some((a) => a.action === "session.git_push_done"));
    expect(await openPr(s, { branch: "feature/two", title: "T" })).toContain("Opened #7");
  });

  it("one it opened is still read once its branch is merged and deleted, by number and by branch", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/merged");
    expect(await openPr(s, { branch: "feature/merged", title: "T" })).toContain("Opened #7");
    (hub.pulls[0] as { state: string }).state = "closed";
    execFileSync("git", ["-C", upstream(), "update-ref", "-d", "refs/heads/feature/merged"]);
    // The next fetch forgets the branch as the agents'.
    expect((await agentGit(["fetch", "origin"])).code).toBe(0);
    const run = s.pullRequests();
    if (!run) throw new Error("no tools");
    for (const args of [{ number: 7 }, { branch: "feature/merged" }]) {
      expect(JSON.parse(await runPullRequestTool(PULL_REQUEST_STATUS_TOOL, args, run))).toMatchObject({ number: 7, state: "closed" });
    }
    // Opening from it again isn't offered: the branch is gone.
    expect(await openPr(s, { branch: "feature/merged", title: "T" })).toContain("isn't a branch an agent pushed");
  });

  it("at most twenty an hour on a repository, whichever session asks; an answer GitHub lost counts", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/many");
    hub.failCreate = 502;
    expect(await openPr(s, { branch: "feature/many", title: "T" })).toContain("may have been opened all the same");
    hub.failCreate = undefined;
    for (let i = 0; i < 19; i++) t.store.noteGitPullRequest(AUTH.sub, REPO, 100 + i, "x");
    expect(await openPr(s, { branch: "feature/many", title: "T" })).toContain("opened 20 pull requests");
    expect(hub.pulls).toEqual([]);
  });

  it("the limit holds for sessions that ask at once", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/one");
    const other = await made(m, connection({ autonomous: true, git: true }));
    commitOn("feature/other");
    expect((await agentGit(["push", "origin", "feature/other"])).code).toBe(0);
    await until(() => t.audits.filter((a) => a.action === "session.git_push_done").length === 2);
    for (let i = 0; i < 19; i++) t.store.noteGitPullRequest(AUTH.sub, REPO, 100 + i, "x");
    const both = await Promise.all([openPr(s, { branch: "feature/one", title: "T" }), openPr(other, { branch: "feature/other", title: "T" })]);
    expect(both.filter((r) => r.startsWith("Opened"))).toHaveLength(1);
    expect(both.filter((r) => r.includes("opened 20 pull requests"))).toHaveLength(1);
    expect(hub.pulls).toHaveLength(1);
  });

  it("a repository that isn't connected, or an unattended guarded run: refused, nothing asked", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/u");
    expect(await openPr(s, { branch: "feature/u", title: "T", repository: "acme/else" })).toContain("acme/else isn't connected for pull requests");
    await s.setMode("guarded", undefined, AUTH);
    const release = s.beginUnattended();
    expect(await openPr(s, { branch: "feature/u", title: "T" })).toContain("nobody is there to approve it");
    release();
    expect(hub.pulls).toEqual([]);
  });

  it("the card shows the session's name with nothing in it that could reorder the line", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/named");
    await s.setMode("guarded", undefined, AUTH);
    Object.defineProperty(s, "name", { value: "a\u202eb\nc" });
    const cards: string[] = [];
    const ask = s.requestUserInput.bind(s);
    s.requestUserInput = (req, ...rest) => {
      cards.push((req as { message?: string }).message ?? "");
      return ask({ ...req, timeoutMs: 1 }, ...rest);
    };
    await openPr(s, { branch: "feature/named", title: "T" });
    expect(cards[0]).toStartWith('"a\\u{202e}b\\u{a}c" opens a pull request');
  });

  it("the owner's saved deny rule refuses it wherever the call came from, a backend that asks no gate included", async () => {
    const m = manager();
    const { s } = await pushed(m, "feature/ruled");
    expect(await m.handle({ type: "approval_rules.add", id: "a", rule: `mcp__codeoid_sandbox__${OPEN_PULL_REQUEST_TOOL}`, effect: "deny", scope: "everywhere" } as never, AUTH, CLIENT)).toMatchObject({ type: "approval_rules.add.result" });
    expect(await openPr(s, { branch: "feature/ruled", title: "T" })).toMatch(/^Refused: .*rule/);
    expect(hub.pulls).toEqual([]);
    expect(t.audits.some((a) => a.action === "session.rule_deny")).toBe(true);
  });

  it("a call spends the autonomous budget; with none left the session is guarded, so the owner is asked", async () => {
    const m = manager();
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    const auth = connection({ autonomous: true, git: true }).auth();
    const tool = (id: string): ProviderEvent => ({ type: "tool_start", toolId: `t-${id}`, sdkToolUseId: `sdk-${id}`, name: `mcp__codeoid_sandbox__${OPEN_PULL_REQUEST_TOOL}`, input: { branch: "b", title: "t" }, approvalId: `ap-${id}` });
    t.script = [[tool("1"), DONE], [tool("2"), DONE]];
    const info = infoOf(await m.handle({ type: "session.create", id: "c", name: "budget", workdir: t.workdir } as never, auth, { ...CLIENT, auth }));
    await m.handle({ type: "session.set_mode", id: "m", sessionId: info?.id as string, mode: "autonomous", maxTurns: 1 } as never, auth, { ...CLIENT, auth });
    const s = m.findByName("budget", AUTH);
    if (!s) throw new Error("no session");
    await s.send("one", AUTH);
    await until(() => t.decisions().length === 1);
    expect(s.toInfo().mode).toBe("autonomous");
    await until(() => s.toInfo().status === "idle");
    await s.send("two", AUTH);
    await until(() => t.decisions().length === 2);
    // Never a gate card of its own (the session's decision asks), and guarded from here.
    expect(t.decisions().map((d) => d.behavior)).toEqual(["allow", "allow"]);
    expect(s.toInfo().mode).toBe("guarded");
  });

  it("the prompt names the tools only while the session has them", async () => {
    const m = manager();
    await connect(m);
    const { session } = await t.autonomous(m);
    await session.send("go", AUTH);
    await until(() => session.toInfo().status === "idle");
    expect(t.lastPromptAppend()).toContain("`git push` work");
    expect(t.lastPromptAppend()).not.toContain("open_pull_request");
    await connect(m, { pullRequests: true, apiToken: "gh-token" });
    // Not while background work runs: a new prompt would restart the backend under it.
    t.sessionEvent({ type: "background_tasks", tasks: [{ id: "bg1", kind: "local_agent", description: "working", status: "running" }] });
    await t.sendWhenReady(session, "meanwhile");
    await until(() => session.toInfo().status === "idle");
    expect(t.lastPromptAppend()).not.toContain("open_pull_request");
    t.sessionEvent({ type: "background_tasks", tasks: [] });
    await t.sendWhenReady(session, "again");
    await until(() => session.toInfo().status === "idle");
    expect(t.lastPromptAppend()).toContain("open_pull_request");
  });
});
