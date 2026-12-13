/**
 * Subprocess environment allowlists (GHSA-38vh vector 3).
 *
 * The daemon's own environment carries codeoid secrets — the ZeroID root
 * key, OAuth HMAC, Telegram bot token — that an agent subprocess (which
 * runs model-directed code by design) must never see. Every provider
 * subprocess therefore gets a BUILT environment: shared safe basics plus a
 * provider-specific policy for its credentials, never a blanket inherit.
 *
 * Escape hatch: `CODEOID_AGENT_ENV_ALLOW=NAME1,NAME2` passes extra exact
 * names through to any provider subprocess (documented per provider).
 */

/**
 * The daemon's OWN namespaces — denied even when a policy's prefix/suffix
 * pattern would match (e.g. `CODEOID_API_KEY`, the ZeroID root key, ends in
 * `_API_KEY` and must never ride pi's credential-suffix rule). Only the
 * explicit `CODEOID_AGENT_ENV_ALLOW` escape hatch overrides this — leaking
 * the root key must require a deliberate operator action, never a pattern
 * accident.
 */
const DENY_PREFIXES = ["CODEOID_", "ZEROID_", "TELEGRAM_"] as const;

/** Safe basics every agent subprocess needs — nothing secret-bearing. */
const SHARED_EXACT = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "LANG", "LANGUAGE",
  "TZ", "TERM", "TMPDIR", "TEMP", "TMP", "COLORTERM",
  // Proxy + TLS trust — needed to reach provider APIs through a corporate
  // proxy / custom CA. Not secrets.
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

export interface SubprocessEnvPolicy {
  /** Exact names to pass through (in addition to the shared basics). */
  exact?: readonly string[];
  /** Name prefixes to pass through (e.g. "ANTHROPIC_"). */
  prefixes?: readonly string[];
  /** Name suffixes to pass through (e.g. "_API_KEY"). */
  suffixes?: readonly string[];
}

/**
 * Build a subprocess environment from `base` (default `process.env`)
 * according to `policy` + the shared basics + the
 * `CODEOID_AGENT_ENV_ALLOW` escape hatch.
 */
export function buildSubprocessEnv(
  policy: SubprocessEnvPolicy,
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const exact = new Set<string>([...SHARED_EXACT, ...(policy.exact ?? [])]);
  const prefixes = policy.prefixes ?? [];
  const suffixes = policy.suffixes ?? [];
  const operatorAllowed = new Set<string>();
  for (const name of (base.CODEOID_AGENT_ENV_ALLOW ?? "").split(",")) {
    const trimmed = name.trim();
    if (trimmed.length > 0) operatorAllowed.add(trimmed);
  }

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    // Explicit operator opt-in wins over everything.
    if (operatorAllowed.has(k)) {
      out[k] = v;
      continue;
    }
    // Daemon-owned namespaces are denied even when a pattern matches.
    if (DENY_PREFIXES.some((p) => k.startsWith(p))) continue;
    if (
      exact.has(k) ||
      prefixes.some((p) => k.startsWith(p)) ||
      suffixes.some((s) => k.endsWith(s))
    ) {
      out[k] = v;
    }
  }
  return out;
}

// ── Caller-supplied extra env (SessionCreateOptions.extraEnv) ────────────────

/**
 * What a caller's extra env may NEVER set on a backend's child process: the
 * variables codeoid owns for credential selection and account isolation, and
 * the ones that change what the backend process loads or where its requests
 * go. A loop controller passes extra env for the work (a test DB URL, a build
 * flag); none of it may swap the account a session runs on, re-point a vendor
 * home at another login, inject code into the backend (NODE_OPTIONS,
 * LD_PRELOAD), or route its bearer token through a proxy.
 *
 * Matched by exact name, namespace prefix, or credential suffix, on
 * upper-case names (anything else is refused outright). Deliberately broad: a
 * controller that needs one of these has to get it through the account system
 * or a trusted setup recipe, not an env side door.
 */
const EXTRA_ENV_DENY_EXACT = new Set([
  // Identity and the vendor homes every account overlay lives under.
  "HOME", "USER", "LOGNAME", "USERPROFILE",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // What runs: the binary lookup, the shell tools run in, Node preloads.
  "PATH", "SHELL", "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS",
  // Where requests go, and which TLS roots let something read them in flight
  // (the REDIRECTING_ENV sets in claude-accounts.ts / account-apply.ts).
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "CODE_ASSIST_ENDPOINT",
  // Variables a tool the backend runs reads as configuration or as a command
  // to execute: shell startup files, pagers and editors, ripgrep's config,
  // glibc's charset-module path.
  "RIPGREP_CONFIG_PATH", "BASH_ENV", "ENV", "PROMPT_COMMAND",
  "PAGER", "GIT_PAGER", "LESSOPEN", "LESSCLOSE", "EDITOR", "VISUAL", "GCONV_PATH",
  // Backend runtime knobs: logging that can echo requests, and where temp
  // files (prompts, patches) land.
  "RUST_LOG", "RUST_BACKTRACE", "TMPDIR", "TEMP", "TMP", "TZ",
  // Build tools that run a wrapper or take flags (a rustc wrapper is a
  // program), CA bundles that let a proxy read requests, the user's SSH
  // agent, and bash options / xtrace prompt (PS4 is expanded, so it runs code).
  "RUSTC_WRAPPER", "RUSTFLAGS", "GOFLAGS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "SSH_AUTH_SOCK",
  "SHELLOPTS", "BASHOPTS", "PS4",
]);
const EXTRA_ENV_DENY_PREFIXES = [
  // codeoid's own namespaces (DENY_PREFIXES above) — tokens, the escape hatch.
  "CODEOID_", "ZEROID_", "TELEGRAM_",
  // Every backend's credential / home / endpoint namespace the account
  // appliers set or scrub (claude-accounts.ts, account-apply.ts).
  "ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "GEMINI_", "GOOGLE_", "QWEN_", "DASHSCOPE_", "BAILIAN_", "PI_",
  // The Antigravity CLI's: its gateway URL, headers and key, CA, account and ADC switch.
  "AGY_", "ANTIGRAVITY_",
  // Cloud credentials (Bedrock, Vertex, Azure) and where telemetry goes.
  "AWS_", "AZURE_", "VERTEX_", "OTEL_",
  // Dynamic-loader injection.
  "LD_", "DYLD_",
  // Toolchains whose env is configuration that can run code or swap
  // credentials: git (hooks via GIT_CONFIG_*, GIT_SSH_COMMAND), npm, Python,
  // Ruby, Perl, the JVM, gcloud. Locale categories (LC_*) too.
  "GIT_", "NPM_CONFIG_", "PYTHON", "RUBY", "PERL5", "PERL_", "JAVA_", "_JAVA_", "JDK_", "CLOUDSDK_", "LC_", "CARGO_",
] as const;
const EXTRA_ENV_DENY_SUFFIXES = ["_API_KEY", "_API_TOKEN", "_AUTH_TOKEN", "_ACCESS_TOKEN", "_REFRESH_TOKEN", "_OAUTH_TOKEN"] as const;
/**
 * Upper-case names only: lower-case twins (`http_proxy`, `npm_config_*`) are
 * read by tools as the same setting, and refusing the shape is simpler and
 * safer than enumerating every twin.
 */
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Git's identity variables, let through the `GIT_` deny: a name and an email
 * run nothing (unlike GIT_SSH_COMMAND or GIT_CONFIG_*), and a workstream
 * sets them so its commits carry its identity (docs/workstreams-design.md §6.2).
 */
export const GIT_IDENTITY_ENV: ReadonlySet<string> = new Set(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]);

function extraEnvRefused(name: string, value: unknown): boolean {
  if (!ENV_NAME.test(name) || typeof value !== "string" || value.includes("\0")) return true;
  if (GIT_IDENTITY_ENV.has(name)) return value.includes("\n");
  return (
    EXTRA_ENV_DENY_EXACT.has(name) ||
    EXTRA_ENV_DENY_PREFIXES.some((p) => name.startsWith(p)) ||
    EXTRA_ENV_DENY_SUFFIXES.some((s) => name.endsWith(s))
  );
}

/**
 * The keys of `extra` codeoid refuses to pass to a backend (denylisted, not a
 * valid variable name, or a non-string / NUL-bearing value). Empty = all allowed.
 */
export function extraEnvViolations(extra: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(extra)
    .filter(([k, v]) => extraEnvRefused(k, v))
    .map(([k]) => k);
}

/**
 * `env` (what codeoid built for the backend, account applied) with the
 * caller's extra env merged over it — minus every refused key, which keeps
 * codeoid's value. Pure. Session refuses such keys up front; filtering here
 * again means a provider built by some other path can't be talked into it.
 */
export function withExtraEnv(
  env: Record<string, string>,
  extra: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!extra) return env;
  const out: Record<string, string> = { ...env };
  for (const [k, v] of Object.entries(extra)) {
    if (!extraEnvRefused(k, v)) out[k] = v;
  }
  return out;
}

/**
 * The header Highflame's AI gateway (firehog) authenticates a sandboxed agent
 * on. Forge injects it at launch carrying the SANDBOX BADGE; see
 * `withGatewayCredential` for why that is the wrong credential to keep.
 */
const GATEWAY_HEADER = "x-highflame-apikey";

/**
 * Re-point the LLM-gateway credential at the identity actually doing the work.
 *
 * Forge launches a sandbox with the per-sandbox BADGE wired in as the gateway
 * credential (`x-highflame-apikey`, plus `ANTHROPIC_AUTH_TOKEN` when the user
 * brought no key of their own). The badge is the sandbox's own identity:
 * codeoid registers its per-session identities with it, which needs no scope
 * since Forge v1.34.0, and its ceiling is the `session:*` / `fs:read` /
 * `pipeline:*` web-operator set.
 *
 * An LLM call should name the identity doing the work, so the gateway
 * credential moves from the badge to the per-session identity. The move first
 * fixed forge#111: Shield then checked a `tools:read` scope before Cedar and
 * refused every prompt the badge sent. Shield dropped that check
 * (highflame-shield#574), so today the move is about attribution.
 *
 * Widening the badge would have been the wrong repair: those scopes would then
 * be held sandbox-wide for the badge's whole life, which is exactly what the
 * per-session identity exists to avoid. The credential moves instead.
 *
 * Two deliberate rules:
 *
 * - **Only rewrites what is already there.** No `x-highflame-apikey` header
 *   means this is not a gateway launch — a local run, or direct-to-provider
 *   mode — and nothing is added. This function cannot put a credential
 *   somewhere one was not already flowing.
 * - **`ANTHROPIC_AUTH_TOKEN` moves only when it is the badge.** Forge sets it
 *   to the badge only in the key-free case, where the badge doubles as the
 *   CLI's boot credential; when the user brought BYOK or a subscription token
 *   it is *theirs* and rides through the gateway to the provider untouched.
 *   Equality with the gateway header is what tells the two apart, so a user's
 *   own credential is never silently swapped for an agent identity.
 *
 * Pure; `env` is not mutated.
 */
export function withGatewayCredential(
  env: Record<string, string>,
  credential: string | undefined,
): Record<string, string> {
  const headers = env.ANTHROPIC_CUSTOM_HEADERS;
  if (!credential || !headers) return env;

  let badge: string | undefined;
  // Claude Code takes newline-separated `Name: value` pairs.
  const rewritten = headers
    .split("\n")
    .map((line) => {
      const sep = line.indexOf(":");
      if (sep < 0) return line;
      if (line.slice(0, sep).trim().toLowerCase() !== GATEWAY_HEADER) return line;
      badge = line.slice(sep + 1).trim();
      return `${line.slice(0, sep)}: ${credential}`;
    })
    .join("\n");
  if (badge === undefined) return env;

  const out: Record<string, string> = { ...env, ANTHROPIC_CUSTOM_HEADERS: rewritten };
  if (out.ANTHROPIC_AUTH_TOKEN === badge) out.ANTHROPIC_AUTH_TOKEN = credential;
  return out;
}

/**
 * Environment for the `pi --mode rpc` subprocess.
 *
 * pi's primary credential store is `~/.pi/agent/auth.json` (HOME is in the
 * shared basics), but its ~60 providers also read env keys. Enumerating
 * every provider's variable is unmaintainable, so the policy is:
 * conventional credential shapes (`*_API_KEY` / `*_API_TOKEN`), the major
 * provider namespaces, pi's own namespace, and POSIX locale categories.
 * Anything else (e.g. `AWS_*` for Bedrock) goes through
 * `CODEOID_AGENT_ENV_ALLOW`.
 */
export function buildPiEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return buildSubprocessEnv(
    {
      prefixes: ["PI_", "LC_", "ANTHROPIC_", "OPENAI_", "GOOGLE_", "GEMINI_"],
      suffixes: ["_API_KEY", "_API_TOKEN"],
    },
    base,
  );
}

/**
 * Environment for the `codex app-server` subprocess.
 *
 * codex's primary credential store is `~/.codex/auth.json` (HOME is in the
 * shared basics — ChatGPT-subscription tokens never transit codeoid), with
 * env-key fallbacks for API-key users. Same posture as pi: conventional
 * credential shapes plus codex's own namespace; anything exotic goes
 * through `CODEOID_AGENT_ENV_ALLOW`.
 */
export function buildCodexEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return buildSubprocessEnv(
    {
      prefixes: ["CODEX_", "OPENAI_", "LC_"],
      suffixes: ["_API_KEY"],
    },
    base,
  );
}

/**
 * Environment for the `gemini --acp` subprocess.
 *
 * gemini-cli's primary credential store is `~/.gemini` (HOME is in the
 * shared basics — Google-account OAuth never transits codeoid), with env
 * fallbacks for API-key users (GEMINI_API_KEY / GOOGLE_* for Vertex).
 */
export function buildGeminiCliEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return buildSubprocessEnv(
    {
      prefixes: ["GEMINI_", "GOOGLE_", "LC_"],
      suffixes: ["_API_KEY"],
    },
    base,
  );
}

/** The qwen-code allowlist policy — shared by the builder and its tests. */
const QWEN_ENV_POLICY: SubprocessEnvPolicy = {
  // The CLI's own namespaces: OPENAI_* is its OpenAI-compatible auth path
  // (key + base URL + model), QWEN_* its own config/runtime namespace,
  // DASHSCOPE_* the Alibaba Model Studio key. Plus POSIX locale categories.
  prefixes: ["OPENAI_", "QWEN_", "DASHSCOPE_", "LC_"],
  suffixes: ["_API_KEY"],
};

/**
 * Environment for the qwen-code CLI the `@qwen-code/sdk` spawns.
 *
 * qwen-code's subscription credential store is `~/.qwen/oauth_creds.json`
 * (HOME is in the shared basics — qwen.ai OAuth never transits codeoid),
 * with env fallbacks for the API-key path (`OPENAI_API_KEY` +
 * `OPENAI_BASE_URL` + `OPENAI_MODEL`, or `DASHSCOPE_API_KEY`).
 *
 * SECURITY — why this returns MORE than an allowlist. Unlike the Claude
 * Agent SDK (which replaces the child env outright), `@qwen-code/sdk` spawns
 * with `{ ...process.env, ...options.env }`. A plain allowlist would
 * therefore be a no-op: everything we left out is still inherited, including
 * the secrets `loadDotEnv` puts in the daemon's env (`CODEOID_API_KEY` = the
 * root ZeroID key, `TELEGRAM_BOT_TOKEN`, provider keys). Since a merge can
 * only add or override keys — never delete them — we explicitly map every
 * non-allowlisted name in `base` to the empty string. After the SDK's merge
 * the child sees exactly the allowlist, and every daemon secret reads as
 * empty rather than leaking to the agent's Bash tool or stdio MCP servers.
 *
 * Pure + exported for unit testing.
 */
export function buildQwenEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const allowed = buildSubprocessEnv(QWEN_ENV_POLICY, base);
  const out: Record<string, string> = { ...allowed };
  for (const name of Object.keys(base)) {
    if (!(name in allowed)) out[name] = "";
  }
  return out;
}
