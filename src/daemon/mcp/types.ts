/**
 * Canonical MCP registry types (see docs/provider-mcp-registry-design.md).
 *
 * A single transport-neutral `McpServerSpec` is the one description of a server;
 * per-backend mounters translate it into that backend's native mount, and the
 * daemon-owned client (`McpHub`, S2) speaks the transport. Tools are keyed by
 * ONE canonical name across every backend so isSafeTool / canUseTool stay a
 * single gate.
 */

/** `readonly` → auto-approve on every backend (like the memory tools);
 *  `prompt` → always route through the approval gate. */
export type McpTrust = "readonly" | "prompt";

/** Tenant binding passed to a tool call. `session` scopes to {workspace,session}
 *  (what codeoid_memory mints per session); `workspace`/`global` widen it. */
export type McpScope = "global" | "workspace" | "session";

/** Launch a local subprocess speaking JSON-RPC over stdio. */
export interface McpStdioTransport {
  kind: "stdio";
  command: string;
  args: string[];
  /** Literal subprocess env. A `${VAR}` value is resolved from the daemon's own
   *  environment at mount time so secrets never live in the config file. */
  env: Record<string, string>;
  /** Where it runs: a workdir server (#395) in its workdir, as Claude, Codex,
   *  the Gemini CLI and Qwen run it; otherwise the daemon user's home. */
  cwd?: string;
}

/** POST JSON-RPC to a streamable-HTTP endpoint. */
export interface McpHttpTransport {
  kind: "http";
  url: string;
  headers: Record<string, string>;
  /** Env-var NAME the daemon reads the bearer token from (never inline/argv). */
  bearerTokenEnv?: string;
  /** OAuth per the MCP authorization spec; the daemon holds the token. */
  oauth?: McpOAuthConfig;
  /**
   * A named credential this server is called with (workstreams §6.5 case 2):
   * a REFERENCE, never the value — the daemon reads the value from its secret
   * store when it connects (mcp/upstream.ts), so no spec, config view or
   * backend argv ever carries it. `header` absent = `Authorization: Bearer`.
   */
  credential?: { id: string; header?: string };
}

/** A remote server's OAuth settings. Everything is optional: with none, the
 *  client discovers the authorization server and registers dynamically. */
export interface McpOAuthConfig {
  /** Pre-registered client id, for servers without dynamic registration. */
  clientId?: string;
  /** Env-var NAME holding that client's secret (never inline). */
  clientSecretEnv?: string;
  /** Scopes to request; omitted, the server's advertised scopes apply. */
  scopes?: string[];
}

/** codeoid's own in-daemon server (codeoid_memory) — tools run in-process
 *  against the live engine; no subprocess or socket. */
export interface McpInProcessTransport {
  kind: "in-process";
}

export type McpTransport = McpStdioTransport | McpHttpTransport | McpInProcessTransport;

/** Normalized, transport-neutral description of one MCP server. */
export interface McpServerSpec {
  /** Server name; tools become `mcp__<name>__<tool>`. */
  name: string;
  transport: McpTransport;
  trust: McpTrust;
  scope: McpScope;
  /** Allowlist of tool names surfaced to the model; undefined = all. */
  toolAllowlist?: string[];
  /** Restrict to these backend ids (e.g. ["claude","codex"]); undefined = all. */
  backends?: string[];
  enabled: boolean;
  /** Escape hatch: sync into the backend's OWN native config instead of
   *  proxying through the daemon (Model-A backends only). */
  native: boolean;
  /** Built-in (codeoid_memory) — not user-declarable; always readonly+session. */
  builtin: boolean;
  /**
   * Where the entry comes from (#395), when not codeoid's own config:
   * `claude-global` — imported from `~/.claude.json` at the daemon level;
   * `claude-local` — the session's workdir in the user's own `~/.claude.json`;
   * `claude-repo` — the workdir's `.mcp.json` or project settings (the repo's
   * choice, reaching other backends only once approved).
   * The workdir ones live only in a session's view, never the registry.
   */
  origin?: "claude-global" | "claude-local" | "claude-repo";
  /** For a workdir entry: a fingerprint of its config, so two workdirs'
   *  same-named servers are different clients (and a repo's edit is a new entry). */
  variant?: string;
}

/** The one namespaced tool name used across ALL backends, so isSafeTool /
 *  canUseTool key off a single form. Matches the claude in-process convention
 *  and the codex normalization (see the mcpServer/elicitation/request fix). */
export function canonicalToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`;
}

/**
 * The server part of an MCP tool name (`mcp__<this>__<tool>`), as the Claude
 * CLI derives it from the server's name: anything outside [A-Za-z0-9_-]
 * becomes `_`, and for a claude.ai connector runs of `_` collapse and the
 * ends are trimmed (CLI 2.1.281). Two names that map to the same prefix give
 * their tools the same names — so a reserved name is reserved in this form.
 */
export function mcpToolPrefix(name: string): string {
  const t = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return name.startsWith("claude.ai ") ? t.replace(/_+/g, "_").replace(/^_|_$/g, "") : t;
}

/** True when a server is configured for OAuth. */
export function isOAuthServer(spec: McpServerSpec): boolean {
  return spec.transport.kind === "http" && spec.transport.oauth !== undefined;
}

/**
 * Backends that mount registry servers natively (their own MCP client, headers
 * fixed at start). They cannot carry a refreshing OAuth token, so they do not
 * mount OAuth servers natively (docs/mcp-oauth-design.md §5).
 */
export const NATIVE_MOUNT_BACKENDS: readonly string[] = ["claude", "codex", "gemini-cli", "antigravity", "qwen", "opencode"];

/**
 * Native-mount backends that still get OAuth servers, through an in-process
 * server in front of the daemon-owned client (#390): codeoid holds and
 * refreshes the token, the backend never sees it.
 */
export const OAUTH_BRIDGED_BACKENDS: readonly string[] = ["claude"];

/**
 * Native-mount backends that get OAuth servers through the daemon's loopback
 * relay (#396, mcp/proxy.ts), with a per-session proxy token.
 */
export const OAUTH_PROXIED_BACKENDS: readonly string[] = ["codex", "gemini-cli", "antigravity", "qwen", "opencode"];

/** Backends an OAuth server does not reach at all yet (none, since #396). */
export const OAUTH_UNSUPPORTED_BACKENDS: readonly string[] = NATIVE_MOUNT_BACKENDS.filter(
  (b) => !OAUTH_BRIDGED_BACKENDS.includes(b) && !OAUTH_PROXIED_BACKENDS.includes(b),
);

/** True when `spec` should be delivered by codeoid owning the client (Model B
 *  + the default for Model A), vs synced into the backend's native config. */
export function isProxied(spec: McpServerSpec): boolean {
  return !spec.native;
}

/** Resolve a `${VAR}` env reference against the daemon env so secrets stay out
 *  of the config file; a literal (no `${...}`) passes through unchanged. */
export function resolveEnvValue(value: string, env: Record<string, string | undefined>): string {
  const m = /^\$\{(\w+)\}$/.exec(value);
  if (!m) return value;
  // Never a workstream credential: the daemon's environment carries every
  // workstream's (CODEOID_CRED_*), and a server config naming one would hand
  // one workstream's secret to a server of any (workstreams W1 audit).
  return isDaemonOwnedEnvName(m[1]) ? "" : (env[m[1]] ?? "");
}

/**
 * Variables no MCP server config may name by `${VAR}` or `bearerTokenEnv`:
 * the workstream credentials (credentials/store.ts). Narrow on purpose — a
 * user's own config naming one of their own `CODEOID_*` variables keeps
 * working as before; a repository's config can name none of codeoid's at all
 * (workdir-servers.ts withoutDaemonSecrets).
 */
export function isDaemonOwnedEnvName(name: string): boolean {
  return name.startsWith("CODEOID_CRED_");
}

/** Resolve every value in an env map via {@link resolveEnvValue}. */
export function resolveEnvMap(
  map: Record<string, string>,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) out[k] = resolveEnvValue(v, env);
  return out;
}
