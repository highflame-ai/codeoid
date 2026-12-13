/**
 * Claude Code's own sandbox, given codeoid's policy (#448). On Linux it is
 * bubblewrap, on macOS Seatbelt, with a proxy for the network, so a host
 * allowlist can be enforced here (no other local provider can).
 *
 *   - `failIfUnavailable`: a CLI that can't build its sandbox fails the
 *     query rather than run commands unsandboxed;
 *   - `autoAllowBashIfSandboxed: false`: a sandboxed command is still asked
 *     about by codeoid's gate, as every command is;
 *   - `allowUnsandboxedCommands: true` with codeoid deciding: a command the
 *     model asks to run outside (`dangerouslyDisableSandbox`) is routed to
 *     the gate by the PreToolUse hook past any allow rule, and asked about
 *     in guarded and interactive mode, refused in autonomous mode
 *     (Session#unsandboxedRequest, #autonomousRefusal);
 *   - filesystem: the home denied whole and its allowlist allowed back
 *     (`denyRead` / `allowRead`, which the CLI enforces as a tmpfs home with
 *     binds: a credential made or replaced later isn't there), the workspace
 *     and the session's command temp dir writable, every hidden path and
 *     container socket unreadable, a repository's hooks and config and every
 *     pinned dir not writable (the CLI's `denyWrite` takes a dir's subtree
 *     with it: what is in a pinned dir is read-only too);
 *   - temp: the CLI's `TMPDIR` is a dir of the session's whose
 *     `claude-<uid>` (where the CLI points its commands' `TMPDIR`) is the
 *     only part writable, and `CLAUDE_CODE_TMPDIR` another, so the CLI's own
 *     transient files (its settings, sockets) are out of the commands'
 *     reach and no session shares a temp dir with another ({@link claudeTempEnv});
 *   - network: `on` allows every host and (Linux) every unix socket a
 *     command can see; `off` denies every host; `allowlist` allows only
 *     those hosts, without asking; the CLI's proxy bridge sockets are shown
 *     to commands unless it is `off`;
 *   - credentials: the credential variables the CLI runs with are denied to
 *     its commands.
 */

import { localServiceSocketPaths } from "./policy.js";
import { lstatSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import { absolutePathEntries, pathWithShim } from "./git-shim.js";
import { pinRefusal, pinsProblem, SandboxPinError } from "./pinned.js";
import type { SandboxRuntime } from "./session-sandbox.js";
import type { SandboxSpec } from "./types.js";

/** A variable whose value is a credential (by name). */
const CREDENTIAL_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)(?:_|$)/i;

/** The variables of the CLI's environment its commands must not see. */
export function credentialEnvNames(env: Record<string, string | undefined>, unset: readonly string[] = []): string[] {
  const names = Object.keys(env).filter((k) => CREDENTIAL_NAME.test(k) || unset.includes(k));
  return [...new Set(names)].sort();
}

/** Where a native session's CLI keeps its temp files, and its commands theirs (SandboxRuntime.claudeTemp). */
export interface ClaudeTempDirs {
  /** `CLAUDE_CODE_TMPDIR`: the CLI's own (its settings file, sockets). Not writable by commands. */
  cli: string;
  /** The CLI's `TMPDIR`: it puts its commands in `<this>/claude-<uid>`. */
  root: string;
  /** `<root>/claude-<uid>`: the commands' `TMPDIR`, the only part of these they may write. */
  commands: string;
}

/**
 * The longest path a unix socket's `bind` takes on Linux: `sun_path` is 108
 * bytes and a path may fill it without a terminating NUL (measured against the
 * CLI's `socat`: sandbox-claude-real.test.ts).
 */
export const UNIX_SOCKET_PATH_MAX = 108;

/**
 * The longest socket path Claude Code's Linux sandbox makes in its temp dir,
 * past the dir itself: `/claude-socks-<16 hex>.sock`, made when its SOCKS
 * proxy has a port of its own (its HTTP bridge, `claude-http-…`, always made,
 * is one shorter). It joins the name to `os.tmpdir()`, which
 * is the `TMPDIR` or `CLAUDE_CODE_TMPDIR` codeoid hands it, and has `socat`
 * listen there; a path past {@link UNIX_SOCKET_PATH_MAX} makes `socat` fail,
 * and every command then fails with "Failed to create bridge sockets".
 */
export const CLAUDE_SOCKET_SUFFIX_MAX = "/claude-socks-0123456789abcdef.sock".length;

/**
 * Why the CLI's sockets wouldn't fit under these temp dirs, or null when they
 * do. Checked where the dirs are made, so a long daemon temp dir is refused
 * with its cause rather than every command failing later without one.
 *
 * Linux only: the socket bridge is the CLI's bubblewrap path. On macOS its
 * sandbox is Seatbelt, which binds no sockets there, and the default temp dir
 * (`/var/folders/…/T/`) is long enough that applying the check would refuse
 * every native session that works today.
 */
export function claudeTempSocketProblem(t: Pick<ClaudeTempDirs, "cli" | "root">, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux") return null;
  for (const dir of [t.cli, t.root]) {
    const longest = Buffer.byteLength(dir) + CLAUDE_SOCKET_SUFFIX_MAX;
    if (longest > UNIX_SOCKET_PATH_MAX)
      return (
        `Claude Code's sandbox can't make its sockets under ${dir}: their paths would be ${longest} bytes, ` +
        `past the ${UNIX_SOCKET_PATH_MAX}-byte limit of a unix socket. Start the daemon with a shorter TMPDIR (e.g. /tmp).`
      );
  }
  return null;
}

/** The CLI's environment for {@link ClaudeTempDirs}. */
export function claudeTempEnv(t: ClaudeTempDirs): Record<string, string> {
  return { TMPDIR: t.root, CLAUDE_CODE_TMPDIR: t.cli };
}

/** POSIX shell single-quoting. */
function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/**
 * The CLI's environment for a native session: its temp dirs
 * ({@link claudeTempEnv}), and the toolchains' cache variables
 * (SandboxSpec.env) for its sandboxed commands only. The cache dir is
 * writable by every sandboxed command, and a cache is code to the toolchain
 * reading it (`CARGO_HOME`'s `config.toml` and `bin/`, a module in
 * `GOMODCACHE`, an install in npx's cache), so nothing that runs outside a
 * sandbox may get them: not the CLI, nor what it starts with its own
 * environment (stdio MCP servers, hooks, a command the owner let run outside
 * the sandbox). So they aren't in the CLI's environment at all: the CLI
 * sources `CLAUDE_ENV_FILE` into every Bash command, and the file codeoid
 * writes (in the CLI's own temp dir, which no command can write) exports
 * them only where the CLI's sandbox marks the command as inside it
 * (`SANDBOX_RUNTIME=1`, which the CLI sets for its sandboxed commands and
 * codeoid takes out of the CLI's own environment). A `CLAUDE_ENV_FILE` of
 * the caller's is sourced after it.
 */
export function claudeNativeEnv(
  spec: Pick<SandboxSpec, "env">,
  temp: ClaudeTempDirs,
  env: Record<string, string | undefined>,
  gitShim?: string,
): Record<string, string | undefined> {
  const { SANDBOX_RUNTIME: _marker, ...rest } = env;
  const exports = Object.entries(spec.env ?? {})
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `  export ${k}=${shQuote(v)}`);
  const own = env.CLAUDE_ENV_FILE;
  const lines = [
    // The CLI's own git is codeoid's shim (git-shim.ts); a command's is the real one (a command the owner let run outside the sandbox pushes as it would).
    ...(gitShim ? ["# codeoid (#448): the CLI's own git runs sandboxed; a command's PATH is the CLI's without it.", `PATH=\${PATH#${shQuote(`${gitShim}:`)}}`, "export PATH"] : []),
    "# codeoid (#448): the toolchains' caches, for commands inside the sandbox only.",
    ...(exports.length > 0 ? ['if [ "${SANDBOX_RUNTIME-}" = 1 ]; then', ...exports, "fi"] : []),
    ...(own ? [`[ -r ${shQuote(own)} ] && . ${shQuote(own)}`] : []),
    "",
  ];
  const file = join(temp.cli, "command-env.sh");
  const part = `${file}.${process.pid}.part`;
  // paths: the CLI's own temp dir: the daemon's, private, which no command can write (claudeTempEnv)
  writeFileSync(part, lines.join("\n"), { mode: 0o600 });
  renameSync(part, file);
  // PATH's absolute entries only (#448 round 5): a relative one (`.`, `node_modules/.bin`) finds a program the CLI starts on the host in the workspace.
  const path = gitShim ? pathWithShim(gitShim, rest.PATH) : rest.PATH === undefined ? undefined : absolutePathEntries(rest.PATH).join(":");
  return { ...rest, ...claudeTempEnv(temp), CLAUDE_ENV_FILE: file, ...(path === undefined ? {} : { PATH: path }) };
}

/**
 * The host's shared temp dirs, denied in Claude's Linux sandbox while
 * Docker access lets its commands connect to every unix socket they can see
 * (tmux's `/tmp/tmux-<uid>`, X11's `/tmp/.X11-unix`, `ssh-agent`'s
 * `/tmp/ssh-*`, an IDE's): what is shown again inside them (the workspace,
 * the session's temp dirs) stays.
 */
export const HOST_SHARED_TEMP: readonly string[] = ["/tmp", "/var/tmp"];

/**
 * The CLI's network proxy bridge sockets in its TMPDIR, as patterns: `claude-http-<hex>.sock` and
 * `claude-socks-<hex>.sock` (random ids), and the multiplexed bridge `srt-mux-<pid>-<n>.sock`.
 */
export const CLAUDE_BRIDGE_SOCKETS: readonly string[] = ["claude-http-*.sock", "claude-socks-*.sock", "srt-mux-*.sock"];

/** The SDK's `sandbox` option for a session whose sandbox is on and native. */
export function claudeSandboxSettings(
  rt: Pick<SandboxRuntime, "spec" | "config">,
  env: Record<string, string | undefined>,
  temp?: ClaudeTempDirs,
  platform: NodeJS.Platform = process.platform,
): SandboxSettings {
  const spec = rt.spec;
  // Every directory the CLI is told to bind by name, checked first (pinned.ts, #448 round 13): never one a link leads from.
  const problem = pinsProblem(spec.pins);
  if (problem) throw new SandboxPinError(pinRefusal(problem));
  const tempDir = temp?.commands ?? spec.tempDir;
  // The CLI's sandbox only lets a command reach domains it was told to allow, and asks about any other. Nobody is
  // there to answer in an unattended (routine, autonomous) session, so "on" with no list behaved like "off": every
  // connection failed with "Proxy CONNECT aborted". "on" means every host, so it says so, and doesn't ask.
  const network: NonNullable<SandboxSettings["network"]> =
    spec.network.mode === "off"
      ? { allowedDomains: [], deniedDomains: ["*"], strictAllowlist: true }
      : spec.network.mode === "allowlist"
        ? { allowedDomains: [...(spec.network.allow ?? [])], strictAllowlist: true }
        : { allowedDomains: ["*"] };
  // Container runtime sockets the owner let in (spec.dockerSockets): the CLI's macOS sandbox allows them by path; its
  // Linux one can't, and blocks every unix socket a command makes unless all are allowed: there the filesystem holds
  // which are reachable (every other runtime socket, the desktop's runtime dir, the system bus, the agent's are denied
  // or hidden), and the host's /tmp (tmux, X11, ssh-agent, an IDE's sockets), which the CLI's sandbox otherwise keeps,
  // is denied too (#448 round 10): only what the sandbox shows of it (the session's own temp dirs) is there.
  // Network "on" allows them too: other sandboxes (bwrap, Seatbelt, Docker) let a command connect to any unix socket
  // it can see, and without this a socket in the workspace (a dev server's, a test's) refused every connect with
  // EPERM in a Claude session only. Not for "off" or "allowlist" by itself: a socket can lead to a host the network
  // policy keeps out. A session whose owner let in Docker or connected a git remote (the gateway) has every socket
  // allowed whatever its network (the CLI can't let in just one), as before: that is the owner's choice.
  // Abstract sockets (D-Bus, X11, systemd's) are named by no path, so no denyRead holds them: they stay out of reach
  // only because the CLI's bubblewrap gives its commands a network namespace of their own, and abstract sockets are
  // per namespace (checked on the real CLI: sandbox-claude-real.test.ts plants a host abstract socket). Should the CLI
  // ever run a command in the host's namespace, every host abstract socket would be reachable with this on.
  const sockets = physical([...(spec.dockerSockets ?? []), ...(spec.gatewaySockets ?? [])]);
  const allSockets = platform === "linux" && (sockets.length > 0 || spec.network.mode === "on");
  if (allSockets) network.allowAllUnixSockets = true;
  else if (sockets.length > 0) network.allowUnixSockets = sockets;
  const hideServices = hidesLocalServices(spec, allSockets);
  const envVars = credentialEnvNames(env, spec.unsetEnv).map((name) => ({ name, mode: "deny" as const }));
  const roots = new Set(spec.projectRoots ?? []);
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: true,
    // Every path physical (physicalOf): the CLI's bubblewrap can't lay a
    // mount through a symlinked dir (`/var/run` → `/run` made every command
    // fail where `/var/run/docker.sock` exists).
    filesystem: {
      allowWrite: physical([spec.workspace, tempDir, ...spec.writable]),
      // The CLI's own settings: a hook or an excluded command written there
      // would run outside the sandbox from the CLI's next start. A
      // repository's hooks and config, for the same reason. And every dir
      // between the workspace and a hidden path in it (nothing renames it away).
      // A pinned dir holding something writable (an added dir's dir on the way to the workspace) isn't denied:
      // the CLI's denial takes the subtree, which would make that read-only; the gate checks the pins instead.
      // Nor a dir held in place (spec.heldInPlace: the working directory and its way up, a held path's parents,
      // #448 round 14): the CLI binds every dir from a writable root down to what it binds in it, so each is a
      // mount point already, no rename (checked on the real CLI: sandbox-claude-real.test.ts "held in place").
      denyWrite: physical([...claudeSettingsPaths(spec.workspace, env), ...denyAround(spec.readOnly ?? [], spec.writable), ...(spec.pinned ?? []).filter((p) => !holdsWritable(p, [spec.workspace, ...spec.writable]))]),
      // Local services' sockets too while the network is off (spec.serviceSockets): those in the host's /tmp are
      // behind its seccomp's unix socket block, or the denied /tmp with every socket allowed.
      denyRead: physical([...spec.hidden, ...spec.containerSockets, ...(spec.serviceSockets ?? []).filter((p) => !HOST_SHARED_TEMP.some((t) => p === t || p.startsWith(`${t}/`)) && !p.startsWith("/private/tmp/")), ...(allSockets ? HOST_SHARED_TEMP : []), ...(hideServices ? localServiceSocketPaths() : [])]),
      // Inside the denied home: the allowlist, and what is written (a workspace in it). Not a worktree location
      // holding the session's folder: the CLI lays what is readable over what is writable, which would make the
      // folder read-only (#448 round 10); the location stays the denied home's scratch dir there.
      // The project roots the same way (they hold the workspace): each split around what is writable in it (readAround).
      allowRead: [
        ...physical([
          spec.workspace,
          tempDir,
          ...spec.writable,
          ...spec.reexposed.filter((r) => !roots.has(r) && !holdsFolder(r, spec.worktreeFolders ?? [])),
          ...readAround([...roots], [spec.workspace, tempDir, ...spec.writable], undefined, [...spec.hidden, ...spec.containerSockets, ...(spec.serviceSockets ?? [])]),
          ...sockets,
        ]),
        // The CLI's network proxy bridge sockets (CLAUDE_BRIDGE_SOCKETS), which it
        // binds in its TMPDIR beside the commands' own dir when it starts. That TMPDIR is in the daemon's private
        // temp dir, which every sandbox hides (root.ts), and with every socket allowed the host's /tmp is denied
        // too: either way commands couldn't reach them, and every connection failed with "Proxy CONNECT aborted"
        // (network "on" and "allowlist" behaved like "off"). The CLI expands these patterns when it builds each
        // command's sandbox, after the sockets exist; the whole TMPDIR can't be shown instead, since that would lay
        // a read-only mount over the commands' writable dir in it (checked on the real CLI).
        // Linux only: the socat bridge is its bubblewrap's; on macOS its Seatbelt reaches the proxy by port.
        ...(temp && platform === "linux" && spec.network.mode !== "off" ? CLAUDE_BRIDGE_SOCKETS.map((name) => join(physicalOf(temp.root), name)) : []),
      ],
    },
    network,
    ...(envVars.length > 0 ? { credentials: { envVars } } : {}),
    ...(rt.config.bwrapPath ? { bwrapPath: rt.config.bwrapPath } : {}),
  };
}

/**
 * Whether Claude's settings must hide local services' sockets (Postgres, MySQL, Redis: localServiceSocketPaths) on top
 * of what the spec hides: whenever every unix socket is allowed (`allSockets`: network "on", a gateway, Docker access)
 * and the spec doesn't already hide them (`serviceSockets`, set for the network off or an allowlist). So allowing every
 * socket reaches none of them, as the CLI's socket block didn't. Without `allSockets` that block keeps them out.
 *
 *   allSockets  serviceSockets  →  hide
 *   no          any                no (the CLI's socket block)
 *   yes         non-empty          no (already in denyRead)
 *   yes         none/empty         yes
 */
export function hidesLocalServices(spec: Pick<SandboxSpec, "serviceSockets">, allSockets: boolean): boolean {
  return allSockets && (spec.serviceSockets?.length ?? 0) === 0;
}

/** Whether `dir` holds one of `writable` (strictly). */
function holdsWritable(dir: string, writable: readonly string[]): boolean {
  const d = physicalOf(dir);
  return writable.some((w) => physicalOf(w).startsWith(`${d}/`));
}

/** Whether `dir` holds one of the session's worktree folders (is a location of it). */
function holdsFolder(dir: string, folders: readonly string[]): boolean {
  const d = resolve(dir);
  return folders.some((f) => resolve(f) !== d && resolve(f).startsWith(`${d}/`));
}

/**
 * `readable` as the CLI's `allowRead` can show it without hiding what is
 * writable: it lays every `allowRead` bind after every `allowWrite` one, so
 * a readable dir holding a writable one (a project root holding the
 * workspace) would make that one read-only. Such a dir is shown entry by
 * entry instead, all but the way down to the writable ones (which
 * `allowWrite` shows). An entry made in it after the query started isn't
 * shown (docs/sandbox.md, Limits). Bounded.
 *
 * Never an entry that is a link (it would be shown by where it leads: the
 * CLI binds physical paths; left out, it isn't there), nor one that is, or
 * is in, a `hidden` path: an `allowRead` equal to a `denyRead` path wins in
 * the CLI. A hidden path strictly inside a shown entry stays hidden: the CLI
 * lays `denyRead` paths inside an `allowRead` one after it (checked on the
 * real CLI, #448 round 12).
 */
export function readAround(readable: readonly string[], writable: readonly string[], limit = 4000, hidden: readonly string[] = []): string[] {
  const out: string[] = [];
  const inside = (child: string, parent: string) => child !== parent && child.startsWith(`${parent}/`);
  const writes = writable.flatMap((w) => [resolve(w), physicalOf(w)]);
  const hides = [...new Set(hidden.flatMap((h) => [resolve(h), physicalOf(h)]))];
  // Only what is hidden in (or is) the readable dir: one holding it (the denied home) is what it is shown in.
  let inBase: string[] = [];
  const isHidden = (p: string) => [resolve(p), physicalOf(p)].some((at) => inBase.some((h) => at === h || inside(at, h)));
  // paths: a look (is it a link: then left out), no write
  const isLink = (p: string) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return true;
    }
  };
  let budget = limit;
  const split = (dir: string, keep: string[]): void => {
    let names: string[] = [];
    // paths: a look (a root's entries, to show around what is writable), no write; links left out
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (--budget < 0) return;
      const at = join(dir, name);
      if (isLink(at) || isHidden(at)) continue;
      const held = keep.filter((w) => w === at || inside(w, at));
      if (held.length === 0) out.push(at);
      else if (!held.includes(at)) split(at, held);
    }
  };
  for (const r of readable) {
    for (const base of new Set([resolve(r), physicalOf(r)])) {
      inBase = hides.filter((h) => h === base || inside(h, base));
      if (isHidden(base)) continue;
      const keep = writes.filter((w) => w === base || inside(w, base));
      if (keep.includes(base)) continue;
      if (keep.length === 0) out.push(base);
      else split(base, keep);
    }
  }
  return [...new Set(out)];
}

/**
 * `readOnly` as the CLI's `denyWrite` can hold it. Its denials win over
 * `allowWrite` wherever they overlap, so a read-only dir holding a writable
 * one (a repository's `worktrees/` holding this worktree's own git dir) is
 * denied entry by entry instead, all but the way down to the writable one:
 * what is made in it later (a worktree added after the query started) isn't
 * held there (docs/sandbox.md, Limits). Read-only paths inside the writable
 * one (its `commondir`) stay as they are.
 */
export function denyAround(readOnly: readonly string[], writable: readonly string[]): string[] {
  const out: string[] = [];
  const inside = (child: string, parent: string) => child !== parent && child.startsWith(`${parent}/`);
  const split = (dir: string, keep: string[]): void => {
    let names: string[] = [];
    // paths: a look (a held dir's entries, to deny around what is writable), no write
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const at = join(dir, name);
      const held = keep.filter((w) => w === at || inside(w, at));
      if (held.length === 0) out.push(at);
      else if (!held.includes(at)) split(at, held);
    }
  };
  for (const r of readOnly) {
    const keep = writable.map((w) => resolve(w)).filter((w) => inside(w, resolve(r)));
    if (keep.length === 0) out.push(r);
    else split(resolve(r), keep);
  }
  return out;
}

/**
 * `p` with no symlink in it: the real path of its longest existing part,
 * with the rest (what doesn't exist yet) appended.
 */
export function physicalOf(p: string): string {
  const missing: string[] = [];
  for (let at = resolve(p); ; at = dirname(at)) {
    try {
      // paths: physical paths for the CLI, after claudeSandboxSettings checked every pin (no link in a pinned path: this changes none); what isn't pinned (a hidden path, a socket) is named where it is
      return join(realpathSync(at), ...missing.reverse());
    } catch {
      if (dirname(at) === at) return resolve(p);
      missing.push(basename(at));
    }
  }
}

function physical(paths: readonly string[]): string[] {
  return [...new Set(paths.map(physicalOf))];
}

/** Whether a tool call asks to run outside the sandbox (Claude's Bash `dangerouslyDisableSandbox`). */
export function asksUnsandboxed(input: unknown): boolean {
  return !!input && typeof input === "object" && (input as Record<string, unknown>).dangerouslyDisableSandbox === true;
}

/**
 * Where the Claude CLI reads settings that can run code or loosen its
 * sandbox (hooks, `sandbox.excludedCommands`, permissions): the project's
 * `.claude` dir in the workspace, and the user's config dir. A command must
 * not write them; the CLI itself still can (it runs outside its sandbox).
 */
export function claudeSettingsPaths(workspace: string, env: Record<string, string | undefined>): string[] {
  const home = env.HOME || homedir();
  return [join(workspace, ".claude"), env.CLAUDE_CONFIG_DIR || join(home, ".claude")];
}
