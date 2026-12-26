/**
 * `open_pull_request` and `pull_request_status` (docs/git-gateway-design.md §11): how an agent whose sandbox holds no
 * GitHub credential opens a pull request for a branch it pushed through the git gateway, and reads its checks. The
 * tools only ask: the daemon decides (SessionManager, Session#decidePullRequest) and talks to GitHub with the
 * credential the owner gave for that remote (`codeoid sandbox git connect --pull-requests`). Nothing here merges,
 * closes, comments, reviews or edits.
 *
 * Served next to `request_directory` by the same server (request-directory.ts), and only to a session that has a
 * remote to open one on.
 */
import { z } from "zod";

export const OPEN_PULL_REQUEST_TOOL = "open_pull_request";
export const PULL_REQUEST_STATUS_TOOL = "pull_request_status";

/** GitHub's own limits (a title of 256, a body of 65,536 characters), the body's with room to spare. */
const TITLE_MAX = 256;
const BODY_MAX = 60_000;

export type PullRequestCall =
  | { kind: "open"; repository?: string; branch: string; base?: string; title: string; body: string; draft: boolean }
  | { kind: "status"; repository?: string; branch?: string; number?: number };

/** Runs a call for one session; resolves with the text the agent reads. Never rejects. */
export type PullRequestHandler = (call: PullRequestCall) => Promise<string>;

const repository = z.string().min(3).max(200).regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, "owner/name").optional();
const branch = z.string().min(1).max(250);

/** Each tool's arguments (the in-process server's shape). */
export const OPEN_PULL_REQUEST_ARGS = {
  branch: branch.describe("The branch to open it from: one you pushed with git push."),
  title: z.string().min(1).max(TITLE_MAX).describe("The pull request's title."),
  body: z.string().max(BODY_MAX).optional().describe("Its description, in Markdown."),
  base: branch.optional().describe("The branch it goes into (default: the repository's default branch)."),
  draft: z.boolean().optional().describe("Open it as a draft."),
  repository: repository.describe("owner/name, when more than one connected repository has the branch."),
};
export const PULL_REQUEST_STATUS_ARGS = {
  branch: branch.optional().describe("The pull request's branch (this or `number`)."),
  number: z.number().int().min(1).max(1_000_000_000).optional().describe("The pull request's number."),
  repository: repository.describe("owner/name, when more than one connected repository is possible."),
};

export const PULL_REQUEST_TOOLS: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
  {
    name: OPEN_PULL_REQUEST_TOOL,
    description:
      "Open a GitHub pull request for a branch you pushed with git push, in the same repository. codeoid opens it as the owner, with a credential you never see. If one is already open for the branch, you get that one. It can't merge, close, comment or edit. In guarded and interactive mode the owner is asked first.",
    inputSchema: jsonSchema(OPEN_PULL_REQUEST_ARGS),
  },
  {
    name: PULL_REQUEST_STATUS_TOOL,
    description: "Read a pull request opened from a branch agents pushed: open, merged or closed, whether it can merge, and each check on its latest commit with its result. Checks still running: finish your turn, or look again later; don't poll in a loop.",
    inputSchema: jsonSchema(PULL_REQUEST_STATUS_ARGS),
  },
];

function jsonSchema(shape: z.ZodRawShape): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(z.object(shape).strict()) as Record<string, unknown>;
  return rest;
}

/** A tool call's input as a call, or what is wrong with it (what the agent reads). */
export function pullRequestCall(tool: string, input: unknown): PullRequestCall | string {
  if (tool === OPEN_PULL_REQUEST_TOOL) {
    const r = z.object(OPEN_PULL_REQUEST_ARGS).strict().safeParse(input ?? {});
    if (!r.success) return `Refused: ${issueOf(r.error)}`;
    // One line, nothing invisible or reordering in it.
    const title = r.data.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\p{Cf}/gu, "").trim();
    if (!title) return "Refused: give the pull request a title.";
    const body = (r.data.body ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    return { kind: "open", branch: r.data.branch, title, body, draft: r.data.draft === true, ...(r.data.base ? { base: r.data.base } : {}), ...(r.data.repository ? { repository: r.data.repository } : {}) };
  }
  if (tool === PULL_REQUEST_STATUS_TOOL) {
    const r = z.object(PULL_REQUEST_STATUS_ARGS).strict().safeParse(input ?? {});
    if (!r.success) return `Refused: ${issueOf(r.error)}`;
    if (!r.data.branch && !r.data.number) return "Refused: give the pull request's `branch` or its `number`.";
    return { kind: "status", ...r.data };
  }
  return `Unknown tool: ${tool.slice(0, 64)}`;
}

function issueOf(e: z.ZodError): string {
  const i = e.issues[0];
  return i ? `${i.path.join(".") || "input"}: ${i.message}` : "bad input";
}

/** Judge and run a call by its tool's name; resolves with the text the agent reads. */
export async function runPullRequestTool(tool: string, input: unknown, run: PullRequestHandler): Promise<string> {
  const call = pullRequestCall(tool, input);
  if (typeof call === "string") return call;
  return run(call).catch((e: unknown) => `Refused: ${e instanceof Error ? e.message : String(e)}`);
}
