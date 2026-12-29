/**
 * GitHub's API for the git gateway's pull requests (docs/git-gateway-design.md §11): which GitHub repository a
 * connected remote is, and the few calls codeoid makes there with the credential the owner gave for it. The
 * credential goes to api.github.com only, never through a redirect, and never into a text.
 */
import type { SshSnapshot } from "./ssh-snapshot.js";
import { redactCredentials, shownName, shownOutput } from "./text.js";
import type { HttpsCredential } from "./upstream.js";

const REQUEST_TIMEOUT_MS = 20_000;
/** More than any answer read here: past it, the answer isn't read. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** Checks listed to the agent. */
const MAX_CHECKS = 100;

/** Where the API is, and the repository a `file://` remote stands in for: changed by a test's own call alone, never by an environment a daemon could be started in. */
const GITHUB = { api: "https://api.github.com", fileRemote: null as string | null };
export function _setGithubForTest(o: { api: string; fileRemote?: string } | null): void {
  GITHUB.api = o?.api ?? "https://api.github.com";
  GITHUB.fileRemote = o?.fileRemote ?? null;
}

/**
 * The GitHub repository (`owner/name`) a connected remote is, or null: an https URL on github.com, or an ssh one
 * whose host is really github.com's by the ssh settings kept with the connection (a `Host` alias counts, by where
 * it leads).
 */
export function githubRepoOf(conn: { url: string; kind: string; ssh?: string | null }): string | null {
  if (GITHUB.fileRemote && conn.url.startsWith("file://")) return GITHUB.fileRemote;
  let path: string;
  if (conn.kind === "https") {
    const m = /^https:\/\/github\.com(?::443)?\/(.+)$/i.exec(conn.url);
    if (!m?.[1]) return null;
    path = m[1];
  } else {
    let snap: SshSnapshot;
    try {
      snap = JSON.parse(conn.ssh ?? "null") as SshSnapshot;
    } catch {
      return null;
    }
    const host = (snap?.hostName ?? snap?.host ?? "").toLowerCase();
    if (host !== "github.com" && host !== "ssh.github.com") return null;
    const m = /^ssh:\/\/[^/]+\/(.+)$/i.exec(conn.url) ?? /^[^/:]+:(?!\/\/)(.+)$/.exec(conn.url);
    if (!m?.[1]) return null;
    path = m[1].replace(/^\/+/, "");
  }
  const parts = path.replace(/\/+$/, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9._-]{1,100}$/.test(p) && !/^\.+$/.test(p))) return null;
  return parts.join("/");
}

type Json = Record<string, unknown>;
type Answer = { ok: true; data: unknown } | { ok: false; status: number; error: string };

/** One API call. Never throws; an answer that isn't 2xx says why, redacted. `status` 0: GitHub didn't answer. */
export async function githubCall(cred: HttpsCredential, method: "GET" | "POST", path: string, body?: Json): Promise<Answer> {
  try {
    const res = await fetch(`${GITHUB.api}${path}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${cred.password}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "codeoid",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await readBounded(res);
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) return { ok: false, status: res.status, error: "GitHub's answer wasn't JSON" };
    }
    if (res.ok) return { ok: true, data };
    // Not followed: GitHub answers so for a repository renamed or moved since.
    if (res.status === 301 || res.status === 307 || res.status === 308) return { ok: false, status: res.status, error: "GitHub has it under another name now (renamed or moved): the owner connects it by that name" };
    return { ok: false, status: res.status, error: `GitHub said ${res.status}${reasonOf(data, cred)}` };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return { ok: false, status: 0, error: timedOut ? "GitHub didn't answer in time" : "GitHub couldn't be reached" };
  }
}

async function readBounded(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One of a 422's errors: its message, else what it says is wrong with which field (`base invalid`). */
function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  const x = obj(e);
  return str(x.message) || [str(x.field), str(x.code)].filter(Boolean).join(" ");
}

/** GitHub's own message and first errors, plain, short, with no credential in them. */
function reasonOf(data: unknown, cred: HttpsCredential): string {
  const d = (data ?? {}) as { message?: unknown; errors?: unknown };
  const errors = Array.isArray(d.errors) ? d.errors.slice(0, 3).map(errorText).filter(Boolean) : [];
  const text = [typeof d.message === "string" ? d.message : "", ...errors].filter(Boolean).join(": ");
  if (!text) return "";
  const plain = redactCredentials(shownOutput(text.split(cred.password).join("…"))).replace(/\s+/g, " ");
  return ` (${shownName(plain).slice(0, 300)})`;
}

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A name GitHub gives (a check's, a login): one plain line. */
const plain = (v: unknown, max = 120): string => shownName(str(v).replace(/\s+/g, " ")).slice(0, max);
const refPath = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");

/** Who the credential is on GitHub and that it reaches the repository: what the owner is told at connect. */
export async function probeGithub(cred: HttpsCredential, repo: string): Promise<{ login: string } | { error: string }> {
  const r = await githubCall(cred, "GET", `/repos/${repo}`);
  if (!r.ok) return { error: `the credential doesn't reach ${repo} on GitHub's API: ${r.error}` };
  if (str(obj(r.data).full_name).toLowerCase() !== repo.toLowerCase()) return { error: `${repo} is ${plain(obj(r.data).full_name) || "another repository"} on GitHub now (renamed or moved): connect it by that name` };
  const me = await githubCall(cred, "GET", "/user");
  const login = me.ok ? str(obj(me.data).login) : "";
  // Who a pull request will be from is the point of asking: never connected without it.
  // An Enterprise Managed User's login has an underscore (`jane_acme`).
  if (!/^[A-Za-z0-9_-]{1,100}(?:\[bot\])?$/.test(login)) return { error: `GitHub didn't say whose the credential is${me.ok ? "" : `: ${me.error}`} (use a user's token)` };
  return { login };
}

/**
 * The credential for pull requests on a remote as it is connected (again), proved, or none. `asked`: the owner wants
 * them now, with a token for them or the remote's own git credential. Not asked: what is `kept` stays, but a copy of
 * the remote's own (`gitBefore`) follows the new one, never left behind with what the owner meant to replace.
 */
export async function pullRequestCredential(o: {
  repo: string | null;
  where: string;
  asked?: { apiToken?: string };
  git?: HttpsCredential;
  gitBefore?: HttpsCredential;
  kept?: HttpsCredential;
}): Promise<{ api?: HttpsCredential } | { error: string }> {
  const { repo, kept } = o;
  const followed = !o.asked && kept !== undefined && o.git !== undefined && kept.password === o.gitBefore?.password;
  if (!o.asked && !followed) return kept ? { api: kept } : {};
  if (!repo) return { error: `pull requests are opened on github.com only, and ${o.where} isn't a repository there` };
  const secret = o.asked?.apiToken?.trim() || o.git?.password;
  if (!secret) return { error: "an ssh key can't open pull requests: give a GitHub token for them too" };
  if (followed && secret === kept?.password) return { api: kept };
  const who = await probeGithub({ username: "", password: secret }, repo);
  if ("error" in who) {
    return { error: followed ? `agents may open pull requests there with this remote's credential, and the new one can't (${who.error}): connect it again with a token for them (--pull-requests --api-token), or disconnect it first to go without them` : who.error };
  }
  return { api: { username: who.login, password: secret } };
}

export interface PullRequestInfo {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  branch: string;
  base: string;
  headSha: string;
  /** GitHub's word on merging it (`clean`, `blocked`, `dirty`, `unstable`, …); absent from a list's answer. */
  mergeable?: string;
}

/** A pull request as the API gives it, when it is one of `repo` from a branch of `repo` itself (not a fork's). */
export function pullRequestOf(data: unknown, repo: string): PullRequestInfo | null {
  const p = obj(data);
  const head = obj(p.head);
  const base = obj(p.base);
  const same = (r: unknown) => str(obj(r).full_name).toLowerCase() === repo.toLowerCase();
  if (typeof p.number !== "number" || !Number.isInteger(p.number) || !same(head.repo) || !same(base.repo)) return null;
  return {
    number: p.number,
    // Written here, never taken from the answer.
    url: `https://github.com/${repo}/pull/${p.number}`,
    state: p.merged === true || str(p.merged_at) ? "merged" : p.state === "open" ? "open" : "closed",
    draft: p.draft === true,
    branch: str(head.ref),
    base: str(base.ref),
    headSha: /^[0-9a-f]{40,64}$/.test(str(head.sha)) ? str(head.sha) : "",
    ...(str(p.mergeable_state) ? { mergeable: plain(p.mergeable_state, 30) } : {}),
  };
}

/** The repository's default branch, or why it can't be said. */
export async function defaultBranchOf(cred: HttpsCredential, repo: string): Promise<{ branch: string } | { error: string }> {
  const r = await githubCall(cred, "GET", `/repos/${repo}`);
  if (!r.ok) return { error: r.error };
  const branch = str(obj(r.data).default_branch);
  return branch ? { branch } : { error: "GitHub didn't say what the repository's default branch is" };
}

/** The commit a branch is at on GitHub now. */
export async function branchTip(cred: HttpsCredential, repo: string, branch: string): Promise<{ sha: string } | { error: string }> {
  const r = await githubCall(cred, "GET", `/repos/${repo}/git/ref/heads/${refPath(branch)}`);
  if (!r.ok) return { error: r.status === 404 ? `${repo} has no branch ${shownName(branch)}` : r.error };
  const sha = str(obj(obj(r.data).object).sha);
  return sha ? { sha } : { error: `${repo} has no branch ${shownName(branch)}` };
}

/** The pull requests from `branch` (of `repo` itself), newest first. */
export async function pullRequestsFrom(cred: HttpsCredential, repo: string, branch: string, state: "open" | "all"): Promise<{ list: PullRequestInfo[] } | { error: string }> {
  const owner = repo.split("/")[0] ?? "";
  const r = await githubCall(cred, "GET", `/repos/${repo}/pulls?${new URLSearchParams({ state, head: `${owner}:${branch}`, per_page: "20", sort: "created", direction: "desc" })}`);
  if (!r.ok) return { error: r.error };
  const list = (Array.isArray(r.data) ? r.data : []).map((p) => pullRequestOf(p, repo)).filter((p): p is PullRequestInfo => p !== null && p.branch === branch);
  return { list };
}

export async function pullRequestByNumber(cred: HttpsCredential, repo: string, number: number): Promise<{ pr: PullRequestInfo } | { error: string }> {
  const r = await githubCall(cred, "GET", `/repos/${repo}/pulls/${number}`);
  if (!r.ok) return { error: r.status === 404 ? `${repo} has no pull request #${number}` : r.error };
  const pr = pullRequestOf(r.data, repo);
  return pr ? { pr } : { error: `#${number} isn't a pull request from a branch of ${repo} itself` };
}

export interface CheckResult {
  name: string;
  /** `success`, `failure`, … once done; `queued`, `in_progress`, `pending` while it isn't. */
  result: string;
}

/**
 * The checks on a commit: check runs, or, for a token GitHub doesn't show those to (a fine-grained one, on a private
 * repository), GitHub Actions' workflow runs; and commit statuses. `unread`: what the credential couldn't read.
 */
export async function checksOf(cred: HttpsCredential, repo: string, sha: string): Promise<{ checks: CheckResult[]; more: boolean; unread: string[] }> {
  const unread: string[] = [];
  const checks: CheckResult[] = [];
  let more = false;
  const take = (data: unknown, key: string, result: (x: Json) => string) => {
    const d = obj(data);
    const rows = Array.isArray(d[key]) ? (d[key] as unknown[]).map(obj) : [];
    if (typeof d.total_count === "number" && d.total_count > rows.length) more = true;
    for (const x of rows) checks.push({ name: plain(x.name ?? x.context), result: plain(result(x), 40) || "unknown" });
  };
  const done = (x: Json) => (x.status === "completed" ? str(x.conclusion) : str(x.status));
  const [runs, statuses] = await Promise.all([
    githubCall(cred, "GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`),
    githubCall(cred, "GET", `/repos/${repo}/commits/${sha}/status?per_page=100`),
  ]);
  if (runs.ok) take(runs.data, "check_runs", done);
  else {
    const wf = await githubCall(cred, "GET", `/repos/${repo}/actions/runs?${new URLSearchParams({ head_sha: sha, per_page: "100" })}`);
    if (wf.ok) take(wf.data, "workflow_runs", done);
    unread.push(wf.ok ? "check runs (GitHub Actions' workflow runs are listed instead)" : `check runs: ${runs.error}`);
  }
  if (statuses.ok) take(statuses.data, "statuses", (x) => str(x.state));
  else unread.push(`commit statuses: ${statuses.error}`);
  return { checks: checks.slice(0, MAX_CHECKS), more: more || checks.length > MAX_CHECKS, unread };
}

/** Open the pull request. `status` 0 in the error: it may have been opened (GitHub's answer was lost or unreadable, or it failed on its side). */
export async function createPullRequest(cred: HttpsCredential, repo: string, p: { branch: string; base: string; title: string; body: string; draft: boolean }): Promise<{ pr: PullRequestInfo } | { error: string; status: number }> {
  const r = await githubCall(cred, "POST", `/repos/${repo}/pulls`, { title: p.title, head: p.branch, base: p.base, body: p.body, draft: p.draft });
  if (!r.ok) return { error: r.error, status: r.status >= 500 || r.status < 300 ? 0 : r.status };
  const pr = pullRequestOf(r.data, repo);
  return pr ? { pr } : { error: "GitHub's answer didn't name the pull request", status: 0 };
}
