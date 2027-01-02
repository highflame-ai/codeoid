/**
 * Which GitHub repository a connected remote is, and what codeoid takes from GitHub's answers
 * (docs/git-gateway-design.md §11).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { _setGithubForTest, checksOf, createPullRequest, githubCall, githubRepoOf, probeGithub, pullRequestCredential, pullRequestOf } from "../daemon/git-gateway/github.js";

const ssh = (hostName: string | undefined, host = "gh-work") => JSON.stringify({ host, ...(hostName ? { hostName } : {}) });

describe("githubRepoOf", () => {
  it("https on github.com alone", () => {
    expect(githubRepoOf({ url: "https://github.com/o/r.git", kind: "https" })).toBe("o/r");
    expect(githubRepoOf({ url: "https://GitHub.com/o/r.x/", kind: "https" })).toBe("o/r.x");
    for (const url of ["https://github.com.evil.example/o/r", "https://gitlab.com/o/r", "https://github.com:8443/o/r", "https://github.com/o", "https://github.com/o/r/s", "https://github.com/o/..", "http://github.com/o/r", "https://evil.example/github.com/o/r"]) {
      expect([url, githubRepoOf({ url, kind: "https" })]).toEqual([url, null]);
    }
  });

  it("ssh by where the kept settings lead, not by the name in the URL", () => {
    expect(githubRepoOf({ url: "git@gh-work:o/r.git", kind: "ssh", ssh: ssh("github.com") })).toBe("o/r");
    expect(githubRepoOf({ url: "ssh://git@ssh.github.com:443/o/r.git", kind: "ssh", ssh: ssh("ssh.github.com", "ssh.github.com") })).toBe("o/r");
    expect(githubRepoOf({ url: "git@github.com:o/r.git", kind: "ssh", ssh: ssh(undefined, "github.com") })).toBe("o/r");
    // A Host alias named github.com that leads elsewhere.
    expect(githubRepoOf({ url: "git@github.com:o/r.git", kind: "ssh", ssh: ssh("git.internal", "github.com") })).toBeNull();
    expect(githubRepoOf({ url: "git@gh-work:o/r.git", kind: "ssh", ssh: ssh(undefined) })).toBeNull();
    expect(githubRepoOf({ url: "git@github.com:o/r.git", kind: "ssh", ssh: null })).toBeNull();
    expect(githubRepoOf({ url: "git@github.com:o/r.git", kind: "ssh", ssh: "{" })).toBeNull();
  });
});

describe("GitHub's answers", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  const serve = (fetch: (req: Request) => Response) => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    _setGithubForTest({ api: `http://127.0.0.1:${server.port}` });
  };
  afterEach(() => {
    server?.stop(true);
    server = null;
    _setGithubForTest(null);
  });
  const cred = { username: "u", password: "ghp_secretsecretsecret" };

  it("a redirect isn't followed (the credential goes nowhere else); an error never repeats the credential", async () => {
    let followed = 0;
    serve((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/moved") return new Response(null, { status: 301, headers: { location: "/elsewhere" } });
      if (p === "/elsewhere") followed++;
      return Response.json({ message: `bad token ${cred.password}\u001b[31m` }, { status: 422 });
    });
    expect(await githubCall(cred, "GET", "/moved")).toMatchObject({ ok: false, status: 301, error: expect.stringContaining("renamed or moved") });
    expect(followed).toBe(0);
    const r = await githubCall(cred, "GET", "/x");
    expect(r).toMatchObject({ ok: false, status: 422, error: "GitHub said 422 (bad token …)" });
  });

  it("a 422 says which field is wrong", async () => {
    serve(() => Response.json({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "base", code: "invalid" }] }, { status: 422 }));
    expect(await githubCall(cred, "POST", "/x", {})).toMatchObject({ error: "GitHub said 422 (Validation Failed: base invalid)" });
  });

  it("whose the credential is: any user's login, an Enterprise Managed User's (an underscore) too; never connected without", async () => {
    let login: unknown = "jane_acme";
    serve((req) => Response.json(new URL(req.url).pathname === "/user" ? { login } : { full_name: "o/r" }));
    expect(await probeGithub(cred, "o/r")).toEqual({ login: "jane_acme" });
    for (login of ["", null, "a b", "x\u202ey"]) expect(await probeGithub(cred, "o/r")).toMatchObject({ error: expect.stringContaining("didn't say whose") });
    expect(await probeGithub(cred, "o/other")).toMatchObject({ error: expect.stringContaining("renamed or moved") });
  });

  it("the credential for them: a token given, or the remote's own; connected again, a copy follows the remote's new one and a token of its own stays", async () => {
    let asked = 0;
    serve((req) => {
      asked++;
      if (req.headers.get("authorization") === "Bearer bad") return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(new URL(req.url).pathname === "/user" ? { login: "jane" } : { full_name: "o/r" });
    });
    const c = (password: string) => ({ username: "jane", password });
    const base = { repo: "o/r", where: "https://github.com/o/r" };
    expect(await pullRequestCredential({ ...base, asked: {}, git: c("git") })).toEqual({ api: c("git") });
    expect(await pullRequestCredential({ ...base, asked: { apiToken: " tok " }, git: c("git") })).toEqual({ api: c("tok") });
    expect(await pullRequestCredential({ ...base, asked: {} })).toMatchObject({ error: expect.stringContaining("an ssh key can't") });
    expect(await pullRequestCredential({ ...base, repo: null, asked: {}, git: c("git") })).toMatchObject({ error: expect.stringContaining("github.com only") });
    asked = 0;
    // Connected again without asking for them.
    expect(await pullRequestCredential({ ...base, git: c("new"), gitBefore: c("old") })).toEqual({});
    expect(await pullRequestCredential({ ...base, git: c("new"), gitBefore: c("old"), kept: c("tok") })).toEqual({ api: c("tok") });
    expect(await pullRequestCredential({ ...base, git: c("old"), gitBefore: c("old"), kept: c("old") })).toEqual({ api: c("old") });
    expect(asked).toBe(0);
    expect(await pullRequestCredential({ ...base, git: c("new"), gitBefore: c("old"), kept: c("old") })).toEqual({ api: c("new") });
    const cant = await pullRequestCredential({ ...base, git: c("bad"), gitBefore: c("old"), kept: c("old") });
    expect(cant).toMatchObject({ error: expect.stringContaining("the new one can't") });
  });

  it("a request to open one whose answer can't tell (a 5xx, a 201 that isn't JSON or names none) may have opened it: status 0; a refusal didn't", async () => {
    let answer = () => new Response("<html>", { status: 201 });
    serve(() => answer());
    const p = { branch: "b", base: "main", title: "t", body: "", draft: false };
    const status = async () => ((await createPullRequest(cred, "o/r", p)) as { status?: number }).status;
    expect(await status()).toBe(0);
    answer = () => Response.json({}, { status: 201 });
    expect(await status()).toBe(0);
    answer = () => Response.json({ message: "x" }, { status: 502 });
    expect(await status()).toBe(0);
    answer = () => Response.json({ message: "x" }, { status: 422 });
    expect(await status()).toBe(422);
  });

  it("no answer is status 0, never a throw", async () => {
    _setGithubForTest({ api: "http://127.0.0.1:1" });
    expect(await githubCall(cred, "POST", "/x", {})).toEqual({ ok: false, status: 0, error: "GitHub couldn't be reached" });
  });

  it("a fork's pull request isn't one of ours, and the link is written here", () => {
    const pr = (head: string) => ({ number: 5, state: "closed", merged_at: "2026-01-01", html_url: "https://evil.example", head: { ref: "b", sha: "a".repeat(40), repo: { full_name: head } }, base: { ref: "main", repo: { full_name: "o/r" } } });
    expect(pullRequestOf(pr("someone/r"), "o/r")).toBeNull();
    expect(pullRequestOf({ ...pr("o/r"), head: { ref: "b", sha: "x", repo: null } }, "o/r")).toBeNull();
    expect(pullRequestOf(pr("O/R"), "o/r")).toMatchObject({ number: 5, url: "https://github.com/o/r/pull/5", state: "merged" });
  });

  it("checks and commit statuses together; what couldn't be read is said", async () => {
    serve((req) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith("/check-runs")) return Response.json({ total_count: 130, check_runs: [{ name: "a\nb", status: "queued", conclusion: null }] });
      return Response.json({ message: "no" }, { status: 403 });
    });
    expect(await checksOf(cred, "o/r", "a".repeat(40))).toEqual({ checks: [{ name: "a b", result: "queued" }], more: true, unread: ["commit statuses: GitHub said 403 (no)"] });
  });
});
