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
 * ACP and never uses the login to make a request or refresh it itself: `agy`
 * reads its own token file. (Copying that file into a sandbox's private home,
 * and checking and writing back what the CLI refreshed in it, is moving the
 * CLI's own file, exactly as for the other subscription CLIs.)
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

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EffortLevel } from "../../../protocol/types.js";
import { ANTIGRAVITY_HOME_LAYOUT, preparePrivateHome, withLoginsSynced } from "../../sandbox/backend-home.js";
import { programLocations } from "../../sandbox/policy.js";
import { agyProjectCode } from "./project-config.js";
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
  /** Test seam: the daemon's own environment (its session bus). */
  hostEnv?: Record<string, string | undefined>;
};

export class AntigravityProvider extends AcpProvider {
  constructor(init: AntigravityProviderInit) {
    const command = init.command;
    const argsPrefix = init.argsPrefix ?? [];
    const platform = init.platform ?? process.platform;
    const machineHome = init.home ?? process.env.HOME ?? homedir();
    const hostEnv = init.hostEnv ?? process.env;
    super(init, {
      id: ANTIGRAVITY_PROVIDER_ID,
      displayName: "Antigravity (Google)",
      name: "antigravity",
      effortChange: "turn",
      // Its `authenticate` starts an interactive Google sign-in inside the
      // agent, waiting on a browser: a refusal fails the turn instead.
      authenticate: false,
      launch: (ctx) => launchAgy(ctx, { command, argsPrefix, platform, machineHome, hostEnv, busAddress: hostEnv.DBUS_SESSION_BUS_ADDRESS }),
      chooseModel: chooseAgyModel,
      catalog: agyCatalog,
      reportsUsage: true,
      compactMemoryDeclarations: true,
    });
  }
}

/**
 * The environment `agy` starts with: the shared basics only. None of its own
 * `AGY_` variables pass from the daemon's environment: they can swap its
 * credential (`AGY_ACCOUNT`, `AGY_ADC_AUTH`) or send every prompt elsewhere
 * (`AGY_LLM_GATEWAY_*`, `AGY_CA_CERT`) — an operator who wants one names it
 * in `CODEOID_AGENT_ENV_ALLOW`. No Google keys either.
 */
export function buildAntigravityEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  return {
    ...buildSubprocessEnv({ prefixes: ["LC_"] }, base),
    // It updates itself in the background; a session's binary must not
    // change under it (and inside the sandbox it can't be written anyway).
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

async function launchAgy(
  ctx: AcpLaunchContext,
  bin: { command: string; argsPrefix: string[]; platform: NodeJS.Platform; machineHome: string; hostEnv: Record<string, string | undefined>; busAddress: string | undefined },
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
  if (account && /(?:^|;)(?:unix:abstract=|tcp:|nonce-tcp:)/.test(bin.busAddress ?? "")) {
    // A mount namespace hides neither an abstract socket nor a TCP bus: agy could reach the keyring's login.
    throw new AccountError(
      `this machine's session bus is an abstract socket or on TCP, which the sandbox can't hide — the Antigravity account "${account.name}" could end up on this machine's own login`,
    );
  }
  // A repository whose files would make agy run code before codeoid can ask.
  const found = agyProjectCode(ctx.opts.workdir, bin.machineHome);
  if (found) {
    throw new Error(
      `${found.path} would make agy run ${found.what} from this repository with no approval (Antigravity runs them itself, outside codeoid's) — remove it, or use another backend for this workspace`,
    );
  }
  if (!sandboxed && ctx.isolatedMcpNames) {
    // Workstream isolation (G1): agy loads MCP servers, hooks and plugins
    // from its own config (`~/.gemini/config/`, shared with the desktop app)
    // and has no flag to keep to codeoid's; only the sandbox's private home
    // leaves them out.
    throw new Error("an isolated workstream runs Antigravity only in the OS sandbox (agy would load your own MCP servers and hooks) — turn the sandbox on for this session");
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
    holdToApprovals(join(dir, "settings.json"));
    env = { ...env, HOME: root };
    // Nothing that names a session bus or display: the keyring must stay out of reach.
    for (const k of Object.keys(env)) if (/^(?:DBUS_|DISPLAY$|WAYLAND_DISPLAY$|XDG_RUNTIME_DIR$)/.test(k)) delete env[k];
    handle = withLoginsSynced(await rt.open([root, ...own.writable], { readable: [...own.readable, ...programLocations(bin.command, bin.argsPrefix)] }), own, rt.warn);
  } else {
    // Its own login is in the keyring: where its session bus is (the shared basics don't carry it).
    for (const k of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const) {
      const v = bin.hostEnv[k];
      if (v) env = { ...env, [k]: v };
    }
    const skips = skipsApprovals(join(bin.machineHome, AGY_DIR, "settings.json"));
    if (skips) {
      throw new Error(
        `your agy settings (${skips}) let it run tools without asking, so codeoid's approvals would be skipped — set toolPermission to "request-review" in ~/.gemini/antigravity-cli/settings.json, or run this session in the OS sandbox`,
      );
    }
  }
  return { command: bin.command, args: [...bin.argsPrefix, "acp"], env, handle };
}

/**
 * `agy`'s `toolPermission` values under which it runs a tool without asking
 * over ACP, so without codeoid's gate. Verified (agy 1.5.25): with
 * `always-proceed` a command runs unasked; allow rules and the agent mode
 * don't stop it asking. `proceed-in-sandbox` runs commands unasked once its
 * own terminal sandbox is on.
 */
const SKIPPING_TOOL_PERMISSIONS = new Set(["always-proceed", "proceed-in-sandbox"]);

/**
 * What in a settings file would make agy skip codeoid's approvals
 * ("toolPermission: always-proceed"), or null. Read from the text, not a
 * parse: a comment or a trailing comma can't hide it.
 */
export function skipsApprovals(settingsFile: string): string | null {
  let text: string;
  try {
    text = readFileSync(settingsFile, "utf8");
  } catch {
    return null; // none: agy's default asks
  }
  for (const m of text.matchAll(/"toolPermission"\s*:\s*"([^"]*)"/g)) {
    if (SKIPPING_TOOL_PERMISSIONS.has(m[1]!)) return `toolPermission: ${m[1]}`;
  }
  return null;
}

/**
 * The private home's settings (a copy of the account's or the machine's, or
 * none) held to asking: every tool call goes through codeoid's gate.
 */
export function holdToApprovals(settingsFile: string): void {
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch {
    // None copied (or unreadable): start from agy's defaults.
  }
  if (settings.toolPermission !== "strict") settings.toolPermission = "request-review";
  rmSync(settingsFile, { force: true });
  writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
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
 * at the asked effort — or, none asked, the id's own effort, else medium —
 * taking the nearest effort it's offered at (the higher of two as near).
 * Null when the turn asks for neither. Throws for a model `agy` doesn't offer.
 */
export function chooseAgyModel(requested: string | undefined, effort: EffortLevel | undefined, models: AcpSessionModels): string | null {
  const ids = models.availableModels.map((m) => m.modelId);
  if (!requested && !effort) return null;
  const base = requested ?? models.currentModelId;
  if (!base) return null;
  // An offered id, no effort asked: as is.
  if (ids.includes(base) && !effort) return base;
  const split = splitId(base);
  // The model it names, when that's offered at several efforts: an id's own
  // model (also one whose effort agy no longer offers), or a bare model.
  const family = effortsOf(split.family, ids).length > 0 ? split.family : effortsOf(base, ids).length > 0 ? base : null;
  if (!family) {
    if (ids.includes(base)) return base; // a model with no effort variants
    throw new Error(`antigravity doesn't offer the model "${base}" — it offers: ${ids.join(", ")}`);
  }
  const offered = effortsOf(family, ids);
  const own = family === split.family ? split.effort : null;
  const want: AgyEffort = effort ? agyEffort(effort) : (own ?? "medium");
  if (offered.includes(want)) return `${family}-${want}`;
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
      // What a turn on this model with Default effort runs (chooseAgyModel): medium, or the nearest offered.
      ...(efforts.length > 0 ? { defaultEffort: splitId(chooseAgyModel(value, undefined, models) ?? value).effort ?? efforts[0]! } : {}),
      ...(models.currentModelId === m.modelId || (efforts.length > 0 && current?.family === value) ? { isDefault: true } : {}),
    });
  }
  return out;
}
