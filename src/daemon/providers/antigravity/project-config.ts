/**
 * A workspace whose project files make the Antigravity CLI run code before
 * codeoid can ask: refused, never started.
 *
 * WHY. agy loads a project's customization from `.agents/` (and `.agent/`,
 * `_agents/`, `_agent/`) in the workdir and every directory above it up to
 * the repository's root, and runs what it finds there without asking:
 * verified (agy 1.5.25), a `.agents/hooks.json` SessionStart and PreToolUse
 * hook ran with no permission request and no trust prompt. An MCP server
 * declared there is a command too, and a plugin can bring either. Over ACP
 * none of these reach codeoid's approvals — unsandboxed it is code from the
 * repository running on the host; in the sandbox it still runs unasked, with
 * the network and the session's copy of the login. A repository's
 * `.gemini/config.json` can point agy at another customization dir
 * (`personal_customization_dir`), which this can't follow: refused too.
 *
 * Rules, skills and AGENTS.md are text the model reads, whatever it then does
 * goes through codeoid's approvals: they don't refuse a workspace.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** agy's names for a project's customization dir. */
export const AGY_PROJECT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

/** What in a customization dir agy runs code from, and what it is. */
const RUNS_CODE: ReadonlyArray<{ name: string; what: string }> = [
  { name: "hooks.json", what: "hooks" },
  { name: "mcp_config.json", what: "MCP servers" },
  { name: "plugins.json", what: "plugins" },
  { name: "plugins", what: "plugins" },
];

export interface ProjectCodeFinding {
  /** The file or dir found. */
  path: string;
  /** What agy would run from it ("hooks", "MCP servers", "plugins", "another customization dir"). */
  what: string;
}

function nonEmpty(path: string): boolean {
  try {
    const st = statSync(path);
    if (st.isDirectory()) return readdirSync(path).length > 0;
    return st.isFile();
  } catch {
    return false;
  }
}

/** Whether a `.gemini/config.json` names another customization dir. */
function redirects(file: string): boolean {
  try {
    return /"personal_customization_dir"\s*:/.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/**
 * The first project file under `workdir` (and the directories above it, up to
 * the repository's root — or, outside a repository, up to but not including
 * the home or `/`) that would make agy run code unasked; null when none.
 */
export function agyProjectCode(workdir: string, home: string = process.env.HOME ?? homedir()): ProjectCodeFinding | null {
  const top = resolve(home);
  for (let dir = resolve(workdir); ; dir = dirname(dir)) {
    // The home and `/` hold the user's own config (agy's global is under ~/.gemini/config), not a project's.
    if (dir === top || dir === dirname(dir)) break;
    for (const name of AGY_PROJECT_DIRS) {
      for (const entry of RUNS_CODE) {
        const path = join(dir, name, entry.name);
        if (nonEmpty(path)) return { path, what: entry.what };
      }
    }
    const config = join(dir, ".gemini", "config.json");
    if (redirects(config)) return { path: config, what: "another customization dir" };
    // The repository's root is the last directory agy looks in.
    if (existsSync(join(dir, ".git"))) break;
  }
  return null;
}
