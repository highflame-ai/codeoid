/**
 * AntigravityProvider — Google's Antigravity CLI (`agy`) as a codeoid
 * backend, driven over ACP (`agy acp`): a Google AI Pro/Ultra subscription's
 * models (Gemini 4, and the Claude models Antigravity offers) with the CLI's
 * own agent and tools.
 *
 * TERMS. Google's Antigravity terms (clause 6) permit running the unmodified
 * harness through its supported interfaces — "calling it as a tool or subagent
 * from another harness", ACP among them — and forbid using its credentials in
 * third-party software. So codeoid only ever starts Google's own binary over
 * ACP and never reads, copies into a request, or refreshes the login itself:
 * `agy` reads its own token file. (Copying that file into a sandbox's private
 * home, and back after the CLI refreshed it, is moving the CLI's own file,
 * exactly as for the other subscription CLIs.)
 *
 * LOGIN. `agy` keeps its login in the desktop keyring when it can reach one,
 * and in `~/.gemini/antigravity-cli/antigravity-oauth-token` otherwise.
 *   - Unsandboxed, the default account: the machine's own login, wherever
 *     `agy` keeps it.
 *   - Sandboxed: the keyring is hidden (the session's runtime dir), so the
 *     CLI runs on a private copy of the token FILE: the account's (a codeoid
 *     sign-in, login-confinement.ts), or the machine's when it has one.
 *   - A named account without the sandbox is refused: `agy` would take the
 *     keyring's login over the account's file — another credential, silently.
 *
 * MODELS. `agy` offers its models on session/new, with the thinking effort in
 * the id (`gemini-4-hydrogen-high`). codeoid shows one entry per model with
 * its efforts, and a turn's model + effort picks the id, switched with
 * `session/set_model` — so an effort change applies from the next turn.
 */

import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EffortLevel } from "../../../protocol/types.js";
import { ANTIGRAVITY_HOME_LAYOUT, preparePrivateHome, withLoginsSynced } from "../../sandbox/backend-home.js";
import { programLocations } from "../../sandbox/policy.js";
import { daemonTempDir } from "../../sandbox/root.js";
import type { SandboxHandle } from "../../sandbox/types.js";
import { AccountError } from "../../accounts.js";
import { AcpProvider, type AcpLaunchContext, type AcpLaunch, type AcpSessionModels, type GeminiAcpProviderInit } from "../acp/index.js";
import { buildSubprocessEnv, withExtraEnv } from "../env.js";
import type { CatalogEntry } from "../interface.js";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/** `agy`'s config dir, relative to its HOME. */
const AGY_DIR = join(".gemini", "antigravity-cli");
/** Its login file, inside {@link AGY_DIR}. */
const TOKEN_FILE = "antigravity-oauth-token";

export type AntigravityProviderInit = GeminiAcpProviderInit & {
  /** Test seam: the platform the keyring rule is judged on. */
  platform?: NodeJS.Platform;
  /** Test seam: the machine's home (where the default account's `agy` dir is). */
  home?: string;
};

export class AntigravityProvider extends AcpProvider {
  constructor(init: AntigravityProviderInit) {
    const command = init.command;
    const argsPrefix = init.argsPrefix ?? [];
    const platform = init.platform ?? process.platform;
    const machineHome = init.home ?? process.env.HOME ?? homedir();
    super(init, {
      id: ANTIGRAVITY_PROVIDER_ID,
      displayName: "Antigravity (Google)",
      name: "antigravity",
      effortChange: "turn",
      // Its `authenticate` starts an interactive Google sign-in inside the
      // agent, waiting on a browser: a refusal fails the turn instead.
      authenticate: false,
      launch: (ctx) => launchAgy(ctx, { command, argsPrefix, platform, machineHome }),
      chooseModel: chooseAgyModel,
      catalog: agyCatalog,
    });
  }
}

/** The environment `agy` starts with: the shared basics and its own `AGY_` settings — no Google keys. */
export function buildAntigravityEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  return {
    ...buildSubprocessEnv({ prefixes: ["AGY_", "LC_"] }, base),
    // It updates itself in the background; a session's binary must not
    // change under it (and inside the sandbox it can't be written anyway).
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

async function launchAgy(
  ctx: AcpLaunchContext,
  bin: { command: string; argsPrefix: string[]; platform: NodeJS.Platform; machineHome: string },
): Promise<AcpLaunch> {
  let env = withExtraEnv(buildAntigravityEnv(), ctx.extraEnv);
  const rt = ctx.sandbox;
  const sandboxed = !!rt?.plan.wrapsBackend;
  const account = ctx.account;
  if (account && !sandboxed) {
    throw new AccountError(
      `the Antigravity account "${account.name}" runs only in the session's OS sandbox — outside it, agy would use this machine's own Antigravity login instead. Turn the sandbox on for this session, or use the default account`,
    );
  }
  if (account && bin.platform !== "linux") {
    throw new AccountError(`Antigravity accounts need Linux: elsewhere codeoid can't keep agy from using this machine's own login`);
  }
  let handle: SandboxHandle | null = null;
  if (rt && sandboxed) {
    // The CLI's whole process starts inside the session's sandbox, in a
    // private home holding a copy of the login file (written back when it
    // refreshed it), its chats the session's own, its program readable.
    const source = join(account ? account.home : bin.machineHome, AGY_DIR);
    if (bin.platform === "linux" && !existsSync(join(source, TOKEN_FILE))) {
      throw new AccountError(
        account
          ? `the Antigravity account "${account.name}" has no sign-in — sign in to it again`
          : "in the sandbox agy can't reach this machine's Antigravity login (it's in the desktop keyring). Sign in an Antigravity account in codeoid and use it for this session",
      );
    }
    const root = rt.privateHome(ANTIGRAVITY_PROVIDER_ID);
    const dir = join(root, AGY_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const own = preparePrivateHome(source, dir, ANTIGRAVITY_HOME_LAYOUT, { state: rt.stateDir(ANTIGRAVITY_PROVIDER_ID) });
    env = { ...env, HOME: root };
    handle = withLoginsSynced(await rt.open([root, ...own.writable], { readable: [...own.readable, ...programLocations(bin.command, bin.argsPrefix)] }), own, rt.warn);
  }
  // Workstream isolation (G1) outside the sandbox: agy loads MCP servers
  // (`~/.gemini/config/mcp_config.json`, shared with the desktop app),
  // plugins and skills from its HOME, and has no flag to keep to codeoid's.
  // An empty private HOME holds none of them — its login is unaffected,
  // since unsandboxed agy reads it from the keyring. (In the sandbox the
  // private home above already holds no MCP config.)
  if (!sandboxed && ctx.isolatedMcpNames) {
    const isolatedHome = daemonTempDir("codeoid-agy-home-");
    // A machine without a keyring keeps agy's login in its file: linked in,
    // so it is still the one used (and a refresh lands in the real file).
    const machineToken = join(bin.machineHome, AGY_DIR, TOKEN_FILE);
    if (existsSync(machineToken)) {
      mkdirSync(join(isolatedHome, AGY_DIR), { recursive: true, mode: 0o700 });
      symlinkSync(machineToken, join(isolatedHome, AGY_DIR, TOKEN_FILE));
    }
    env = { ...env, HOME: isolatedHome };
    return { command: bin.command, args: [...bin.argsPrefix, "acp"], env, handle, cleanup: () => rmSync(isolatedHome, { recursive: true, force: true }) };
  }
  return { command: bin.command, args: [...bin.argsPrefix, "acp"], env, handle };
}

// ── Models ────────────────────────────────────────────────────────────────────

/** `agy`'s effort suffixes, lowest first. */
const AGY_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
type AgyEffort = (typeof AGY_EFFORTS)[number];
const SUFFIX = /-(low|medium|high|xhigh)$/;

/** A model id split into its model and effort: `gemini-4-hydrogen-high` → (`gemini-4-hydrogen`, high). */
function splitId(id: string): { family: string; effort: AgyEffort | null } {
  const m = SUFFIX.exec(id);
  return m ? { family: id.slice(0, m.index), effort: m[1] as AgyEffort } : { family: id, effort: null };
}

/** codeoid's effort as the nearest of `agy`'s. */
function agyEffort(effort: EffortLevel): AgyEffort {
  if (effort === "off" || effort === "minimal" || effort === "low") return "low";
  if (effort === "medium") return "medium";
  if (effort === "high") return "high";
  return "xhigh";
}

/** The efforts a model is offered at, lowest first. */
function effortsOf(family: string, ids: readonly string[]): AgyEffort[] {
  return AGY_EFFORTS.filter((e) => ids.includes(`${family}-${e}`));
}

/**
 * The id a turn runs: the asked model (an id, or a model without its effort)
 * at the asked effort, or the nearest effort it's offered at. Null when the
 * turn asks for neither. Throws for a model `agy` doesn't offer.
 */
export function chooseAgyModel(requested: string | undefined, effort: EffortLevel | undefined, models: AcpSessionModels): string | null {
  const ids = models.availableModels.map((m) => m.modelId);
  if (!requested && !effort) return null;
  const base = requested ?? models.currentModelId;
  if (!base) return null;
  const { family, effort: own } = ids.includes(base) ? splitId(base) : { family: base, effort: null };
  const offered = effortsOf(family, ids);
  if (!ids.includes(base) && offered.length === 0) {
    throw new Error(`antigravity doesn't offer the model "${base}" — it offers: ${ids.join(", ")}`);
  }
  if (offered.length === 0) return base; // a model with no effort variants
  const want: AgyEffort = effort ? agyEffort(effort) : (own ?? (offered.includes("medium") ? "medium" : offered[0]!));
  if (offered.includes(want)) return `${family}-${want}`;
  // Not offered at that effort: the nearest, preferring the higher.
  const at = AGY_EFFORTS.indexOf(want);
  const nearest = [...offered].sort((a, b) => Math.abs(AGY_EFFORTS.indexOf(a) - at) - Math.abs(AGY_EFFORTS.indexOf(b) - at) || AGY_EFFORTS.indexOf(b) - AGY_EFFORTS.indexOf(a))[0]!;
  return `${family}-${nearest}`;
}

/** One catalog entry per model, its efforts listed (`Gemini 4 Hydrogen (High)` → `Gemini 4 Hydrogen`, low…xhigh). */
export function agyCatalog(models: AcpSessionModels): CatalogEntry[] {
  const ids = models.availableModels.map((m) => m.modelId);
  const out: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const m of models.availableModels) {
    const { family, effort } = splitId(m.modelId);
    const efforts = effort ? effortsOf(family, ids) : [];
    const value = efforts.length > 0 ? family : m.modelId;
    if (seen.has(value)) continue;
    seen.add(value);
    const name = (m.name ?? value).replace(/\s*\((?:Low|Medium|High|XHigh)\)$/, "");
    const current = models.currentModelId ? splitId(models.currentModelId) : null;
    out.push({
      value,
      displayName: name,
      ...(m.description ? { description: m.description } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(efforts.length > 0 && current?.family === value && current.effort ? { defaultEffort: current.effort } : {}),
      ...(models.currentModelId === m.modelId || (efforts.length > 0 && current?.family === value) ? { isDefault: true } : {}),
    });
  }
  return out;
}
