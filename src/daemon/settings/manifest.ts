/**
 * The settings manifest — codeoid's single, declarative description of every
 * user-tunable knob. The daemon serves it over `settings.schema`; the web,
 * TUI, and (later) mobile clients render it generically. Adding a knob is one
 * entry here, picked up by every frontend — no per-client edits.
 *
 * Backing stores (both hand-editable directly, which is the point):
 *   - `config` fields → `~/.codeoid/config.json`, validated by the zod schema
 *     in `src/config.ts` (that schema stays the authoritative validator; the
 *     `default`/`min`/`max` here are display hints only).
 *   - `env` fields → `~/.codeoid/.env` (`KEY=value`). All SECRETS are env-backed
 *     so a secret never lands in config.json through the UI.
 *
 * `key` is the stable client-facing id: the dotted config path for config
 * fields, the env-var name for env fields. `store.ts` maps a key back to its
 * field via `fieldByKey`.
 */

import type { SettingField, SettingsManifest, SettingsTab } from "../../protocol/types.js";

/** Bump when the manifest SHAPE changes (fields added/removed/retyped). */
export const MANIFEST_VERSION = 1;

// ── Field builders — keep the tab tables terse ────────────────────────────────

/** A config.json-backed field. `key` defaults to the dotted path. */
function cfg(path: string, label: string, help: string, extra: Partial<SettingField> = {}): SettingField {
  return { key: path, path, label, help, kind: "string", backing: "config", applies: "restart", ...extra };
}

/** A `.env`-backed field. `key` is the env-var name. */
function env(envVar: string, label: string, help: string, extra: Partial<SettingField> = {}): SettingField {
  return { key: envVar, envVar, label, help, kind: "string", backing: "env", applies: "restart", ...extra };
}

/** An env-backed secret (value never echoed to a client). */
function secret(envVar: string, label: string, help: string, extra: Partial<SettingField> = {}): SettingField {
  return { key: envVar, envVar, label, help, kind: "secret", backing: "env", secret: true, applies: "restart", ...extra };
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

const general: SettingsTab = {
  id: "general",
  title: "General",
  icon: "⚙",
  description: "Daemon-wide defaults applied to every session.",
  groups: [
    {
      id: "session",
      title: "Session defaults",
      description: "Applied when a new session is created.",
      fields: [
        cfg("session.defaultProvider", "Default backend", "Backend for new sessions that don't pick one (claude, codex, pi, qwen, …). Backends differ in how strictly they gate tool use (qwen runs read-only shell commands without asking), so this changes the default posture for every unqualified session. Must be a backend this daemon can start — saving one it can't is refused. Existing sessions and the conductor keep their own.", {
          envVar: "CODEOID_DEFAULT_PROVIDER",
          placeholder: "claude",
        }),
        cfg("session.defaultModel", "Default model", "Model for new sessions — an alias (opus / sonnet / haiku) or a full model id.", {
          envVar: "CODEOID_DEFAULT_MODEL",
          placeholder: "opus",
        }),
        cfg("session.fallbackModel", "Fallback model", "Retried automatically on a 429/529 from the primary model (Claude only). Alias or full id.", {
          envVar: "CODEOID_FALLBACK_MODEL",
        }),
        cfg("session.idleReleaseMinutes", "Stop idle backends after (minutes)", "A session idle this long has its backend process (the Claude CLI, codex, pi, …) and everything it started (MCP servers, commands still running) stopped, freeing their memory; the next message starts it again and resumes the conversation. Never while a turn, background work or an approval is pending. 0 keeps them running.", {
          kind: "float",
          envVar: "CODEOID_IDLE_RELEASE_MINUTES",
          min: 0,
          default: 30,
        }),
        cfg("session.turnStallTimeoutMs", "Turn stall timeout (ms)", "Force-recover a turn whose model stream goes silent this long. 0 disables the watchdog.", {
          kind: "int",
          envVar: "CODEOID_TURN_STALL_TIMEOUT_MS",
          min: 0,
          default: 300000,
        }),
        cfg("session.mcpToolTimeoutMs", "MCP tool timeout (ms)", "Per-call timeout for external MCP servers. Must be below the stall timeout. 0 uses the SDK default.", {
          kind: "int",
          envVar: "CODEOID_MCP_TOOL_TIMEOUT_MS",
          min: 0,
          default: 120000,
        }),
        cfg("session.attachTailBytes", "Attach tail (bytes)", "History replayed on attach for paging clients; older scrollback is paged on demand.", {
          kind: "int",
          min: 1024,
          default: 524288,
          advanced: true,
        }),
        cfg("session.resumeMaxSessions", "Resume session cap", "Sessions restored from disk on daemon start, newest-first. Resume is also time-boxed, so raising this costs startup time; sessions past the cap stay on disk.", {
          kind: "int",
          envVar: "CODEOID_RESUME_MAX_SESSIONS",
          min: 1,
          default: 200,
          advanced: true,
        }),
        cfg("session.lazyLoad", "Load history on first use", "A resumed session loads its scrollback and history the first time it is opened or used, not at daemon start. Off loads every session's at start (more memory).", {
          kind: "boolean",
          envVar: "CODEOID_SESSION_LAZY_LOAD",
          default: true,
          advanced: true,
        }),
      ],
    },
    {
      id: "auto-rotate",
      title: "Auto-rotation",
      description: "Proactively roll the backing session over before it hits the context ceiling (lossless — history stays in memory/recall).",
      fields: [
        cfg("autoRotate.enabled", "Enable auto-rotation", "Soft-rotate the session as it approaches the context window.", {
          kind: "boolean",
          envVar: "CODEOID_AUTO_ROTATE",
          default: false,
        }),
        cfg("autoRotate.warnPct", "Warn threshold", "Context occupancy (0–1) at which to warn. Below this, no action.", {
          kind: "float",
          envVar: "CODEOID_AUTO_ROTATE_WARN_PCT",
          min: 0,
          max: 1,
          default: 0.75,
          advanced: true,
        }),
        cfg("autoRotate.rotatePct", "Rotate threshold", "Occupancy (0–1) that triggers a soft rotation (only when enabled).", {
          kind: "float",
          envVar: "CODEOID_AUTO_ROTATE_PCT",
          min: 0,
          max: 1,
          default: 0.9,
        }),
        cfg("autoRotate.hardRotatePct", "Hard rotate ceiling", "Occupancy (0–1) that rotates regardless of the enabled toggle — a safety net.", {
          kind: "float",
          envVar: "CODEOID_AUTO_ROTATE_HARD_PCT",
          min: 0,
          max: 1,
          default: 0.97,
          advanced: true,
        }),
        cfg("autoRotate.minTurnsBeforeRotate", "Min turns before rotate", "Never rotate within the first N turns — the seed prompt matters.", {
          kind: "int",
          envVar: "CODEOID_AUTO_ROTATE_MIN_TURNS",
          min: 0,
          default: 5,
          advanced: true,
        }),
      ],
    },
    {
      id: "display",
      title: "Display",
      fields: [
        cfg("telemetry.osc8", "Terminal hyperlinks (OSC-8)", "Emit clickable OSC-8 hyperlinks in terminal output.", {
          kind: "enum",
          envVar: "CODEOID_OSC8",
          default: "auto",
          options: [
            { value: "auto", label: "Auto", description: "Detect terminal support." },
            { value: "force", label: "Always" },
            { value: "disable", label: "Never" },
          ],
        }),
      ],
    },
    {
      id: "fork",
      title: "Fork",
      fields: [
        cfg("fork.setup", "Fork setup command", "Shell command run once in a fresh fork worktree to make it buildable (e.g. `bun install`).", {
          placeholder: "bun install",
        }),
      ],
    },
    {
      id: "worktree-setup",
      title: "Worktree setup recipe",
      description:
        "A repository's committed .codeoid/setup.yaml says which ignored files to copy and which directories to share (writable links into your checkout) into a worktree codeoid creates. Those steps always apply; its command is a separate opt-in, per recipe.",
      fields: [
        cfg(
          "worktree.setup.runCommands",
          "Run recipe commands",
          "Whether a recipe's setup command may run in a new worktree. With Trusted recipes it runs only while the recipe is the one you trusted with `codeoid worktree trust` in that repository — a changed recipe runs nothing until trusted again. It runs the repository's committed scripts as you. Reading a recipe never runs anything.",
          {
            kind: "enum",
            default: "never",
            applies: "live",
            options: [
              { value: "never", label: "Never", description: "Copy and share files only." },
              { value: "trusted-repos", label: "Trusted recipes", description: "Run the command of a recipe trusted with `codeoid worktree trust`." },
            ],
          },
        ),
      ],
    },
  ],
};

const sandbox: SettingsTab = {
  id: "sandbox",
  title: "Sandbox",
  icon: "🛡",
  description:
    "The OS sandbox agents' commands run in (docs/sandbox.md): the workspace and a private temp dir writable, everything else read-only, credential stores hidden, container sockets unreachable. Each session can choose its own; autonomous sessions, routines and loops don't start where it can't run.",
  groups: [
    {
      id: "sandbox-default",
      title: "Default for new sessions",
      description: "What a session gets when it doesn't choose. A running session keeps its own until changed on it.",
      fields: [
        cfg("sandbox.provider", "Sandbox", "auto: bubblewrap on Linux, Seatbelt on macOS. docker: a container of the image below. off: agents' commands run with your full rights, unattended work too.", {
          kind: "enum",
          envVar: "CODEOID_SANDBOX",
          default: "auto",
          applies: "next-session",
          options: [
            { value: "auto", label: "Automatic", description: "bubblewrap on Linux, Seatbelt on macOS." },
            { value: "bwrap", label: "bubblewrap (Linux)" },
            { value: "seatbelt", label: "Seatbelt (macOS)" },
            { value: "docker", label: "Docker", description: "A container per backend or command; the image must carry the backend's runtime." },
            { value: "off", label: "Off", description: "No sandbox: commands can read your credentials and change any file you can." },
          ],
        }),
        cfg("sandbox.network", "Network", "What a sandboxed command may reach. allowlist: only the hosts below — enforced by Claude's own sandbox only; elsewhere it means no network, and the session says so.", {
          kind: "enum",
          envVar: "CODEOID_SANDBOX_NETWORK",
          default: "on",
          applies: "next-session",
          options: [
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
            { value: "allowlist", label: "Allowlist" },
          ],
        }),
        cfg("sandbox.allowedHosts", "Allowed hosts", "With the allowlist: hosts a command may reach (example.com, *.example.com).", {
          kind: "string[]",
          envVar: "CODEOID_SANDBOX_ALLOWED_HOSTS",
          applies: "next-session",
        }),
        cfg("sandbox.hiddenPaths", "More hidden paths", "Hidden on top of the built-in list (codeoid's data, ~/.ssh, ~/.aws, ~/.kube, ~/.docker, ~/.gnupg, ~/.config/gh, ~/.netrc, agent logins, keyrings, …). ~ expands.", {
          kind: "string[]",
          envVar: "CODEOID_SANDBOX_HIDDEN_PATHS",
          applies: "next-session",
        }),
        cfg("sandbox.worktreeRoots", "More worktree locations", "More places a sandboxed session may check out git worktrees, on top of <repo>-worktrees/ and <repo>/.worktrees/: each repository gets <root>/<repo>/, and each session writes only its own folder there. ~ expands; a relative path is the repository's (at most one level up: ../wt). A root that isn't there is used only once you create it. Refused: /, your home or a dir holding it, a hidden dir of your home (~/.config, ~/.local, …), ~/Library, codeoid's config dir, a system dir, a dir holding the repository.", {
          kind: "string[]",
          envVar: "CODEOID_SANDBOX_WORKTREE_ROOTS",
          applies: "next-session",
        }),
        cfg("sandbox.projectRoots", "Project roots (readable)", "Where sandboxed commands may read other repositories, read-only — and see what other sessions did in their checkouts there. @parent is the parent of the session's repository (e.g. ~/Workspace for a session in ~/Workspace/codeoid), the default. ~ expands. Credentials and secret files (.env, .npmrc, …) stay hidden inside. Writing elsewhere is per session: /sandbox add <dir>, or the agent asks (request_directory). Refused: /, your home or a dir holding it, a hidden dir of your home, ~/Library, codeoid's config dir, a system dir; empty: none.", {
          kind: "string[]",
          envVar: "CODEOID_SANDBOX_PROJECT_ROOTS",
          default: ["@parent"],
          applies: "next-session",
        }),
        cfg("sandbox.git.enabled", "Git gateway for agents", "Agents' own git fetch and push reach remotes you connected (codeoid sandbox git connect) with your existing credentials, which never enter the sandbox. Off: no session gets the gateway.", {
          kind: "boolean",
          envVar: "CODEOID_SANDBOX_GIT",
        }),
        cfg("sandbox.push.enabled", "Push for agents", "Agents' own git push reaches remotes you connected (codeoid sandbox git connect) through the git gateway, with your existing credentials, which never enter the sandbox: branches of their own, fast-forward only; never main, master or the remote's default branch, no deletes, no tags. Guarded and interactive mode ask you per push; autonomous mode pushes. Off: fetch still works, pushes are refused.", {
          kind: "boolean",
          envVar: "CODEOID_SANDBOX_PUSH",
          default: true,
          applies: "next-session",
        }),
        cfg("sandbox.push.protectedBranches", "Branches agents never push to", "Besides the remote's default branch, always protected. A trailing * matches a prefix (release/*).", {
          kind: "string[]",
          envVar: "CODEOID_SANDBOX_PUSH_PROTECTED",
          default: ["main", "master"],
          applies: "next-session",
        }),
        cfg("sandbox.docker.socket", "Docker access", "Let sandboxed commands reach the container runtime's socket (Docker, rootless Docker, Podman; Docker Desktop on macOS) — for tests that start containers (testcontainers). Docker access can reach the whole machine: a container can mount /. Sessions say \"sandboxed, Docker access\"; a session can turn it on for itself (asked of its owner).", {
          kind: "boolean",
          envVar: "CODEOID_SANDBOX_DOCKER_SOCKET",
          default: false,
          applies: "next-session",
        }),
      ],
    },
    {
      id: "sandbox-providers",
      title: "Providers",
      fields: [
        cfg("sandbox.bwrapPath", "bubblewrap binary", "Absolute path to bwrap. Unset: the one on PATH.", { advanced: true, applies: "next-session", placeholder: "/usr/bin/bwrap" }),
        cfg("sandbox.docker.image", "Docker image", "The image a Docker sandbox runs. It must carry what the backend runs (a shell; node for pi and the Gemini CLI).", {
          envVar: "CODEOID_SANDBOX_DOCKER_IMAGE",
          default: "node:22-bookworm-slim",
          applies: "next-session",
        }),
        cfg("sandbox.docker.runtime", "Docker runtime", "runsc runs each container on gVisor (a separate kernel).", { advanced: true, applies: "next-session", placeholder: "runsc" }),
      ],
    },
  ],
};

const memory: SettingsTab = {
  id: "memory",
  title: "Memory & Context",
  icon: "🧠",
  description: "The verbatim episodic store, its in-context index, and how history crosses backends.",
  groups: [
    {
      id: "episodic",
      title: "Episodic memory",
      fields: [
        cfg("memory.enabled", "Enable memory", "Store episodes and expose recall tools to every backend.", {
          kind: "boolean",
          envVar: "CODEOID_MEMORY",
          default: true,
        }),
        cfg("memory.dbPath", "Memory database path", "SQLite file holding the episodic store. Relative paths resolve under the config dir.", {
          envVar: "CODEOID_MEMORY_DB_PATH",
          default: "memory.db",
          advanced: true,
        }),
        cfg("memory.model", "Embedding model", "Hugging Face model id used for episode embeddings.", {
          envVar: "CODEOID_MEMORY_MODEL",
          placeholder: "Xenova/bge-small-en-v1.5",
          advanced: true,
        }),
        cfg("memory.embeddings.enabled", "Semantic recall", "Embed episodes so recall matches by meaning, not just keywords. Off skips the model entirely and recall runs on full-text search alone.", {
          kind: "boolean",
          envVar: "CODEOID_MEMORY_EMBEDDINGS",
          default: true,
        }),
        cfg("memory.embeddings.maxWindows", "Embedding windows per episode", "How many ~1600-character slices of a long episode get embedded. More finds matches deeper in long tool output, at about 45 ms of background CPU each.", {
          kind: "int",
          default: 8,
          min: 1,
          max: 64,
          advanced: true,
        }),
        cfg("memory.modelCacheDir", "Model cache dir", "Where embedding weights are cached.", {
          envVar: "CODEOID_MEMORY_CACHE_DIR",
          default: "models",
          advanced: true,
        }),
        cfg("memory.clusters.enabled", "Episode clustering", "Cluster episodes for higher-level recall (experimental).", {
          kind: "boolean",
          envVar: "CODEOID_MEMORY_CLUSTERS",
          default: false,
          advanced: true,
        }),
      ],
    },
    {
      id: "workspace-index",
      title: "Workspace index",
      description: "The always-in-context pointer to the verbatim store.",
      fields: [
        cfg("workspaceIndex.enabled", "Enable workspace index", "Keep a compact, always-in-context index of recent episodes.", {
          kind: "boolean",
          envVar: "CODEOID_WORKSPACE_INDEX",
          default: true,
        }),
        cfg("workspaceIndex.episodeThreshold", "Reindex after N episodes", "Rebuild the index once this many new episodes accumulate.", {
          kind: "int",
          envVar: "CODEOID_WORKSPACE_INDEX_EPISODE_THRESHOLD",
          min: 1,
          default: 5,
          advanced: true,
        }),
        cfg("workspaceIndex.timeThresholdMs", "Reindex interval (ms)", "Maximum time before the index is rebuilt.", {
          kind: "int",
          envVar: "CODEOID_WORKSPACE_INDEX_TIME_MS",
          min: 1,
          default: 60000,
          advanced: true,
        }),
        cfg("workspaceIndex.debounceMs", "Reindex debounce (ms)", "Coalesce bursts of activity before reindexing.", {
          kind: "int",
          envVar: "CODEOID_WORKSPACE_INDEX_DEBOUNCE_MS",
          min: 1,
          default: 15000,
          advanced: true,
        }),
      ],
    },
    {
      id: "context-strategy",
      title: "Cross-backend context",
      description: "How a session's history is handed to a backend on switch / fork / rotate.",
      fields: [
        env("CODEOID_CONTEXT_STRATEGY", "Context strategy", "`transcript` re-seeds a text transcript (classic). `vws` seeds a compact session map + lets the backend page the verbatim store on demand (lossless, context-light).", {
          kind: "enum",
          default: "transcript",
          applies: "next-session",
          options: [
            { value: "transcript", label: "Transcript", description: "Front-load a text transcript." },
            { value: "vws", label: "Verbatim Working Set", description: "Compact map + demand-paging." },
          ],
        }),
        cfg("session.seedBudgetChars", "Seed budget (chars)", "Hard cap on the history a fork or backend switch carries into the first prompt. 0 = computed from the target model's window.", {
          kind: "int",
          envVar: "CODEOID_SEED_BUDGET_CHARS",
          min: 0,
          default: 0,
          advanced: true,
        }),
        cfg("session.seedCharsPerToken", "Seed chars per token", "Used to size the carried-over history against the target window. Code and tool output run ~2.2; lower this if forks hit \"Prompt is too long\".", {
          kind: "float",
          envVar: "CODEOID_SEED_CHARS_PER_TOKEN",
          min: 0.5,
          default: 2,
          advanced: true,
        }),
        cfg("session.seedWindowFraction", "Seed window fraction", "Share of the target window the carried-over history may fill; the rest is left for the system prompt, tools and the reply.", {
          kind: "float",
          envVar: "CODEOID_SEED_WINDOW_FRACTION",
          min: 0.05,
          max: 0.95,
          default: 0.7,
          advanced: true,
        }),
        cfg("session.nativeContinuation", "Continue natively", "On a fork, backend switch or rewind, hand Claude and Codex the conversation in their own form — their own fork, or native history — instead of a text transcript. The transcript is still the fallback.", {
          kind: "boolean",
          envVar: "CODEOID_NATIVE_CONTINUATION",
          default: true,
          advanced: true,
        }),
      ],
    },
    {
      id: "compress",
      title: "Output compression",
      description: "Homegrown CLI-output compressor (disabled by default).",
      fields: [
        cfg("compress.enabled", "Enable compression", "Compress large command output before it enters the context.", {
          kind: "boolean",
          envVar: "CODEOID_COMPRESS",
          default: false,
        }),
        cfg("compress.minBytes", "Minimum size (bytes)", "Skip compression for output smaller than this.", {
          kind: "int",
          envVar: "CODEOID_COMPRESS_MIN_BYTES",
          min: 0,
          default: 1024,
          advanced: true,
        }),
        cfg("compress.compressPipes", "Compress piped output", "Also compress output from piped commands.", {
          kind: "boolean",
          envVar: "CODEOID_COMPRESS_PIPES",
          default: false,
          advanced: true,
        }),
        cfg("compress.excludeCommands", "Never compress commands", "Command names whose output is always kept verbatim.", {
          kind: "string[]",
          envVar: "CODEOID_COMPRESS_EXCLUDE",
          advanced: true,
        }),
        cfg("compress.excludePatterns", "Never compress patterns", "Output patterns that are always kept verbatim.", {
          kind: "string[]",
          envVar: "CODEOID_COMPRESS_EXCLUDE_PATTERNS",
          advanced: true,
        }),
      ],
    },
  ],
};

const fleet: SettingsTab = {
  id: "fleet",
  title: "Fleet & Dispatch",
  icon: "🚦",
  description: "The per-tenant conductor supervisor and the send-class work queue.",
  groups: [
    {
      id: "conductor",
      title: "Conductor",
      fields: [
        cfg("conductor.enabled", "Enable conductor", "Run the per-tenant fleet-supervisor session.", { kind: "boolean", default: true }),
        cfg("conductor.name", "Conductor name", "Display name / `attach conductor` target.", { default: "conductor", advanced: true }),
        cfg("conductor.provider", "Conductor provider", "Backend that drives the conductor (fleet tools currently work only under `claude`).", { default: "claude" }),
        cfg("conductor.model", "Conductor model", "Model override for the conductor. Empty = the provider default.", { advanced: true }),
      ],
    },
    {
      id: "dispatch",
      title: "Dispatch queue",
      description: "Send-class fleet actions run through a durable work queue.",
      fields: [
        cfg("dispatch.enabled", "Enable dispatch", "Allow the conductor to enqueue send-class fleet work.", {
          kind: "boolean",
          envVar: "CODEOID_DISPATCH_ENABLED",
          default: true,
        }),
        cfg("dispatch.maxConcurrentWorkers", "Max concurrent workers", "Most spawned workers running at once, per tenant.", { kind: "int", min: 1, default: 2 }),
        cfg("dispatch.workerToolBudget", "Worker tool budget", "Autonomous tool-call budget per spawned worker.", { kind: "int", min: 1, default: 50 }),
        cfg("dispatch.failureLimit", "Failure limit", "Consecutive failures before a task auto-blocks.", { kind: "int", min: 1, default: 2, advanced: true }),
        cfg("dispatch.tickMs", "Tick interval (ms)", "Dispatcher claim/reclaim/deliver cadence.", { kind: "int", min: 250, default: 5000, advanced: true }),
        cfg("dispatch.leaseMs", "Claim lease (ms)", "An unrenewed claim past this is reclaimed.", { kind: "int", min: 10000, default: 600000, advanced: true }),
        cfg("dispatch.retryBaseMs", "Retry backoff base (ms)", "Base backoff for retryable failures — doubles per attempt.", { kind: "int", min: 0, default: 15000, advanced: true }),
        cfg("dispatch.holdMaxMs", "Approval hold limit (ms)", "Longest a loop attempt may wait on an approval while keeping its worker slot.", { kind: "int", min: 60000, default: 7200000, advanced: true }),
      ],
    },
    {
      id: "routines",
      title: "Routines",
      description: "Scheduled and triggered agent runs (docs/routines.md). Each routine carries its own schedule, budgets, and approval posture; these are the daemon-wide limits.",
      fields: [
        cfg("routines.enabled", "Enable routines", "Run routines on their schedules and triggers. Off pauses every routine without deleting any.", {
          kind: "boolean",
          envVar: "CODEOID_ROUTINES_ENABLED",
          default: true,
        }),
        cfg("routines.maxConcurrentRuns", "Max concurrent runs", "Routine runs executing at once; the rest wait their turn.", {
          kind: "int",
          min: 1,
          max: 50,
          envVar: "CODEOID_ROUTINES_MAX_CONCURRENT",
          default: 2,
        }),
        cfg("routines.minIntervalSeconds", "Minimum interval (s)", "Floor for how often any routine may fire.", { kind: "int", min: 60, max: 86400, default: 60, advanced: true }),
        cfg("routines.apiFiresPerHour", "API fires per hour", "Fires accepted per routine per hour on its API endpoint.", { kind: "int", min: 1, max: 10000, default: 30, advanced: true }),
        cfg("routines.missedGraceSeconds", "Missed-fire grace (s)", "A fire later than this (the daemon was down) is missed; the routine's catch-up setting decides what happens.", { kind: "int", min: 10, max: 86400, default: 120, advanced: true }),
        cfg("routines.tickMs", "Scheduler tick (ms)", "How often the scheduler checks for due routines.", { kind: "int", min: 250, max: 60000, default: 1000, advanced: true }),
      ],
    },
    {
      id: "loops",
      title: "Loops",
      description: "Runs that pursue an objective until the daemon's own checks pass (docs/loops.md). Watches start repair runs from failing CI checks and review comments.",
      fields: [
        cfg("loops.watchPollSeconds", "Watch poll interval (s)", "How often loop watches read GitHub for failing checks and review comments.", { kind: "int", min: 60, max: 86400, default: 300, advanced: true }),
      ],
    },
    {
      id: "mcp-control",
      title: "External control (MCP)",
      description: "Let outside agents (Claude Code, Cursor, CI) drive sessions through `/mcp/control`. Every call is scope-checked and audited under the caller's identity.",
      fields: [
        cfg("mcpControl.enabled", "Enable control endpoint", "Mount `/mcp/control`. Off by default.", {
          kind: "boolean",
          envVar: "CODEOID_MCP_CONTROL_ENABLED",
          default: false,
        }),
        cfg("mcpControl.allowActions", "Allow actions", "Expose create / send / interrupt / destroy. Off = observe only.", {
          kind: "boolean",
          envVar: "CODEOID_MCP_CONTROL_ACTIONS",
          default: false,
        }),
        cfg("mcpControl.requireDelegated", "Require agent identity", "Accept only delegated agent tokens, so each caller is its own revocable principal.", {
          kind: "boolean",
          default: false,
        }),
        cfg("mcpControl.maxWaitSeconds", "Max wait (s)", "Upper bound for `wait_for_session`.", { kind: "int", min: 1, max: 600, default: 120, advanced: true }),
        cfg(
          "mcpControl.oauth.enabled",
          "OAuth sign-in for connectors",
          "Let a claude.ai custom connector (the Claude apps, Claude Duet) sign in to /mcp/control. Each sign-in shows a pairing code you approve in Settings → Connections or with `codeoid mcp connections approve <code>`; its tokens act as you, delegated. Needs the public URL below, reachable from Anthropic's servers on port 443. docs/mcp-control.md.",
          { kind: "boolean", default: false, envVar: "CODEOID_MCP_CONTROL_OAUTH" },
        ),
        cfg(
          "mcpControl.oauth.publicUrl",
          "Public URL",
          "This daemon's public HTTPS origin as a connector reaches it, e.g. https://codeoid.example.com (no path). The connector's URL is this plus /mcp/control.",
          { envVar: "CODEOID_MCP_CONTROL_PUBLIC_URL", placeholder: "https://codeoid.example.com" },
        ),
        // mcpControl.allowedOrigins is file-config only on purpose: it is the
        // DNS-rebinding guard, and widening it from a browser settings page is
        // exactly the vector it closes.
      ],
    },
  ],
};

// ── Per-backend tabs (one per supported backend) ──────────────────────────────

const claude: SettingsTab = {
  id: "claude",
  title: "Claude",
  icon: "✳",
  description: "The default in-process backend (Anthropic SDK). Always enabled. Sign in with your Claude subscription, or set an API key.",
  groups: [
    {
      id: "claude-auth",
      title: "Authentication",
      description: "Sign in above to use a Claude subscription — no key to paste. A key is only needed instead of signing in, or for cluster labeling.",
      fields: [
        // Written by "Sign in with Claude", not typed. It is still a manifest
        // field (and so still hand-editable, clearable, and visible as set)
        // because a credential the UI can create but not show or revoke is a
        // credential nobody can reason about. `next-session`, not `restart`:
        // the store updates process.env live and each Claude turn builds its
        // subprocess env fresh, so the next session picks it up.
        secret("CLAUDE_CODE_OAUTH_TOKEN", "Claude subscription token", "Set by “Sign in with Claude”. A long-lived token from your Claude subscription, used instead of an API key.", {
          applies: "next-session",
        }),
        secret("ANTHROPIC_API_KEY", "Anthropic API key", "Used by the Claude backend when not signed in, and for cluster labeling."),
        env("CLAUDE_CODE_USE_BEDROCK", "Use Amazon Bedrock", "Route Claude through Amazon Bedrock (requires AWS credentials in the environment).", {
          kind: "boolean",
          default: false,
          advanced: true,
        }),
      ],
    },
    {
      id: "claude-cli",
      title: "Claude Code CLI",
      fields: [
        cfg(
          "providers.claude.command",
          "Claude Code CLI",
          "Empty: the CLI bundled with codeoid, which its sandbox is tested against. `claude` (your system install) or an absolute path: run that one instead, e.g. for a model the bundled CLI doesn't support yet. Used only if it is no older than the bundled CLI; a newer one runs, and sessions say its sandbox behaviour is untested. It runs as you: only your own token can change it.",
          { advanced: true, placeholder: "claude" },
        ),
      ],
    },
  ],
};

const codex: SettingsTab = {
  id: "codex",
  title: "Codex",
  icon: "▲",
  description: "OpenAI Codex CLI over app-server. Credentials come from `~/.codex/auth.json`.",
  groups: [
    {
      id: "codex-provider",
      title: "Backend",
      fields: [
        cfg("providers.codex.enabled", "Enable Codex", "Register the codex backend in the provider catalog.", { kind: "boolean", default: true }),
        cfg("providers.codex.command", "Codex command", "Binary to spawn — a wrapper script or absolute path.", { default: "codex", advanced: true }),
      ],
    },
    {
      id: "codex-policy",
      title: "Approval & sandbox",
      description: "Defaults for Codex's native gates. The session mode still drives these unless you pin a value here.",
      fields: [
        env("CODEX_APPROVAL_POLICY", "Approval policy", "When Codex asks before acting. Default is derived from the session mode (autonomous → never).", {
          kind: "enum",
          applies: "next-session",
          options: [
            { value: "untrusted", label: "Untrusted", description: "Ask for anything not trusted." },
            { value: "on-request", label: "On request" },
            { value: "never", label: "Never", description: "Autonomous." },
          ],
        }),
        env("CODEX_SANDBOX_POLICY", "Sandbox policy (without codeoid's sandbox)", "Codex's own sandbox when codeoid's OS sandbox is off or can't run. With it on, codex runs workspace-write inside codeoid's sandbox and this is ignored (see the Sandbox tab).", {
          kind: "enum",
          default: "danger-full-access",
          advanced: true,
          applies: "next-session",
          options: [
            { value: "read-only", label: "Read only" },
            { value: "workspace-write", label: "Workspace write" },
            { value: "danger-full-access", label: "Full access" },
          ],
        }),
      ],
    },
  ],
};

const geminiCli: SettingsTab = {
  id: "gemini-cli",
  title: "Gemini CLI",
  icon: "◆",
  description: "Google gemini-cli over ACP (streaming + tools). Auth: a Gemini API key or Vertex — for a consumer Google subscription, use the Antigravity backend.",
  groups: [
    {
      id: "gemini-cli-provider",
      title: "Backend",
      fields: [
        cfg("providers.geminiCli.enabled", "Enable Gemini CLI", "Register the gemini-cli backend in the provider catalog.", { kind: "boolean", default: true }),
        cfg("providers.geminiCli.command", "Gemini command", "Binary to spawn — a wrapper script or absolute path.", { default: "gemini", advanced: true }),
      ],
    },
  ],
};

const antigravity: SettingsTab = {
  id: "antigravity",
  title: "Antigravity",
  icon: "◇",
  description:
    "Google's Antigravity CLI (agy) over ACP: a Google AI Pro/Ultra subscription's models with agy's own agent and tools. Sign in with Google under Accounts; a sandboxed session needs such an account (the machine's own agy login lives in the desktop keyring, which the sandbox hides).",
  groups: [
    {
      id: "antigravity-provider",
      title: "Backend",
      fields: [
        cfg("providers.antigravity.enabled", "Enable Antigravity", "Register the antigravity backend in the provider catalog (when agy is installed).", { kind: "boolean", default: true }),
        cfg("providers.antigravity.command", "agy command", "Binary to spawn — a wrapper script or absolute path.", { default: "agy", advanced: true }),
      ],
    },
  ],
};

const pi: SettingsTab = {
  id: "pi",
  title: "pi",
  icon: "π",
  description: "The pi coding agent over RPC. Credentials come from `~/.pi/agent/auth.json`.",
  groups: [
    {
      id: "pi-provider",
      title: "Backend",
      fields: [
        cfg("providers.pi.enabled", "Enable pi", "Register the pi backend in the provider catalog.", { kind: "boolean", default: true }),
        cfg("providers.pi.command", "pi command", "Binary to spawn — a wrapper script or absolute path.", { default: "pi", advanced: true }),
        env("PI_CONFIG_DIR", "pi config dir", "Override pi's config/credential directory.", { advanced: true }),
      ],
    },
  ],
};

const opencode: SettingsTab = {
  id: "opencode",
  title: "opencode",
  icon: "◇",
  description:
    "opencode 2.2.5+ over its HTTP server: one private server per daemon (docs/opencode.md). Its model credentials are codeoid's own — the Anthropic, OpenAI and Google keys, the Qwen backend's key, the OpenAI-compatible endpoints — handed to opencode from files, never through its environment; or a sign-in stored in codeoid's opencode database. Every setting here is read when the daemon starts its opencode server.",
  groups: [
    {
      id: "opencode-provider",
      title: "Backend",
      fields: [
        cfg("providers.opencode.enabled", "Enable opencode", "Register the opencode backend in the provider catalog.", { kind: "boolean", default: true }),
        cfg("providers.opencode.command", "opencode command", "Binary to spawn — a name on PATH, a wrapper script or an absolute path. Must be opencode 2.2.5 or a later 2.2.", {
          default: "opencode",
          advanced: true,
        }),
        cfg("providers.opencode.agent", "Agent", "The opencode agent sessions run: `build`, `plan` (read-only planning), or one of your own. Empty: opencode's default (`build`).", {
          placeholder: "build",
        }),
        cfg("providers.opencode.model", "Default model", "Model for sessions that don't pick one, as `provider/model` (e.g. `qwen/qwen3.8-max`, `anthropic/claude-sonnet-5`). Empty: opencode's default among the models codeoid offers it; with none, a turn fails saying what to set.", {
          placeholder: "provider/model",
        }),
        cfg(
          "providers.opencode.hostedModels",
          "opencode's hosted models",
          "Offer opencode's own hosted models (provider `opencode`: opencode.ai / Zen, its free no-key models included), and let opencode fetch its model catalog from opencode.ai. Off: they're not offered, nor picked as a default, and a session's code goes only to providers codeoid or your opencode config gave a credential for.",
          { kind: "boolean", default: false },
        ),
      ],
    },
    {
      id: "opencode-storage",
      title: "Storage",
      description: "Where codeoid's opencode keeps its sessions and files — never your own opencode's.",
      fields: [
        cfg("providers.opencode.dbPath", "Database", "opencode's database for codeoid's sessions. Default: `opencode/opencode.db` beside codeoid's database. Relative paths resolve from codeoid's config dir. Moving it starts opencode's sessions afresh (codeoid's history carries over).", {
          advanced: true,
        }),
        cfg("providers.opencode.dataDir", "Data dir", "opencode's logs, shell output, state and caches. Default: an `opencode` folder beside codeoid's transcript dir. Relative paths resolve from codeoid's config dir.", {
          advanced: true,
        }),
      ],
    },
  ],
};

const openai: SettingsTab = {
  id: "openai",
  title: "OpenAI",
  icon: "○",
  description: "Stateless in-daemon OpenAI backend. Registered only when an API key is present.",
  groups: [
    {
      id: "openai-auth",
      title: "Authentication",
      fields: [secret("OPENAI_API_KEY", "OpenAI API key", "Enables the openai backend and is used for its API calls.")],
    },
  ],
};

const gemini: SettingsTab = {
  id: "gemini",
  title: "Gemini",
  icon: "✦",
  description: "Stateless in-daemon Google Gemini backend. Registered only when an API key is present.",
  groups: [
    {
      id: "gemini-auth",
      title: "Authentication",
      fields: [secret("GOOGLE_API_KEY", "Google API key", "Enables the gemini backend. GEMINI_API_KEY is also accepted.")],
    },
  ],
};

const llamacpp: SettingsTab = {
  id: "llamacpp",
  title: "Local (llama.cpp)",
  icon: "▢",
  description: "A local llama.cpp server (`llama-server`) for fully offline GGUF models. Off by default — codeoid can't tell at startup whether a server is listening at the configured URL. External MCP servers are opt-in via `providers.llamacpp.mcpServers` in config.json; see docs/local-models.md.",
  groups: [
    {
      id: "llamacpp-provider",
      title: "Backend",
      fields: [
        cfg("providers.llamacpp.enabled", "Enable local backend", "Register the llamacpp backend in the provider catalog.", { kind: "boolean", default: false }),
        cfg("providers.llamacpp.baseUrl", "Server URL", "llama-server's OpenAI-compatible endpoint.", { default: "http://127.0.0.1:8080/v1" }),
        cfg("providers.llamacpp.apiKey", "API key", "Only checked if llama-server was started with --api-key; otherwise any non-empty value.", { default: "sk-local", advanced: true }),
        cfg("providers.llamacpp.model", "Default model name", "Cosmetic — llama-server serves whatever GGUF it was launched with.", { advanced: true }),
      ],
    },
  ],
};

const identity: SettingsTab = {
  id: "identity",
  title: "Identity & Auth",
  icon: "🔐",
  description: "ZeroID issuer, tenant identity, and browser sign-in.",
  groups: [
    {
      id: "zeroid",
      title: "ZeroID",
      fields: [
        cfg("zeroidUrl", "ZeroID URL", "Auth issuer — a preset (`highflame`, `highflame-dev`, `local`) or any URL.", {
          envVar: "ZEROID_URL",
          default: "highflame",
        }),
        secret("CODEOID_API_KEY", "ZeroID API key", "API key (`zid_sk_…`) exchanged for a session token."),
        cfg("auth.issuer", "Expected issuer", "Override the expected JWT `iss` claim. Empty = derived from the ZeroID URL.", {
          envVar: "ZEROID_ISSUER",
          advanced: true,
        }),
        cfg("auth.audience", "Expected audience", "Override the expected JWT audience claim.", { envVar: "ZEROID_AUDIENCE", advanced: true }),
      ],
    },
    {
      id: "tenant",
      title: "Agent identity (multi-tenant)",
      fields: [
        cfg("agentIdentity.accountId", "Account ID", "ZeroID tenant account for agent-identity registration.", {
          envVar: "ZEROID_ACCOUNT_ID",
          default: "personal",
        }),
        cfg("agentIdentity.projectId", "Project ID", "ZeroID tenant project.", { envVar: "ZEROID_PROJECT_ID", default: "dev" }),
      ],
    },
    {
      id: "oauth",
      title: "Browser sign-in (OAuth)",
      description: "Google OAuth authorization server — populated only when both client id and secret are set.",
      fields: [
        cfg("oauth.clientId", "OAuth client id", "Client id advertised by the built-in authorization server.", {
          envVar: "CODEOID_OAUTH_CLIENT_ID",
          default: "codeoid",
          advanced: true,
        }),
        secret("GOOGLE_CLIENT_ID", "Google client id", "Google OAuth client id (with the secret, enables browser sign-in).", { advanced: true }),
        secret("GOOGLE_CLIENT_SECRET", "Google client secret", "Google OAuth client secret.", { advanced: true }),
      ],
    },
  ],
};

const frontends: SettingsTab = {
  id: "frontends",
  title: "Frontends",
  icon: "📱",
  description: "Clients that connect to this daemon.",
  groups: [
    {
      id: "telegram",
      title: "Telegram",
      description: "Set a bot token and an allowlist to run the Telegram frontend.",
      fields: [
        secret("TELEGRAM_BOT_TOKEN", "Bot token", "BotFather token that enables the Telegram frontend."),
        env("TELEGRAM_ALLOWED_USER_IDS", "Allowed user ids", "Numeric Telegram user ids permitted to use the bot (required with a token).", {
          kind: "string[]",
        }),
      ],
    },
    {
      id: "slack",
      title: "Slack",
      description: "Set the app and bot tokens and an allowlist to run the Slack frontend (docs/slack.md).",
      fields: [
        secret("CODEOID_SLACK_APP_TOKEN", "App token", "App-level token (xapp-…) with connections:write: the Socket Mode connection."),
        secret("CODEOID_SLACK_BOT_TOKEN", "Bot token", "Bot User OAuth Token (xoxb-…) the app posts with."),
        env("CODEOID_SLACK_ALLOWED_USER_IDS", "Allowed member ids", "Slack member ids permitted to use the app (required with the tokens).", {
          kind: "string[]",
        }),
        env("CODEOID_SLACK_TEAM_ID", "Workspace id", "Only messages from this Slack workspace (T…) are taken. Unset: any workspace the app receives from.", {}),
      ],
    },
    {
      id: "web",
      title: "Web",
      fields: [
        env("CODEOID_FS_BROWSE_ROOT", "File-browser root", "Bounds the web folder picker and every session workdir to this directory. Unset: the picker browses the whole filesystem (starting at your home directory) and workdirs can be anywhere.", {}),
        cfg("embed.allowedOrigins", "Embed SSO allowed origins", "Parent origins (scheme://host[:port]) permitted to frame the web UI and pre-authenticate it via the URL-hash handoff. Empty = the hash handoff is disabled (safe default).", {
          kind: "string[]",
          envVar: "CODEOID_EMBED_ALLOWED_ORIGINS",
        }),
      ],
    },
  ],
};

const hooks: SettingsTab = {
  id: "hooks",
  title: "Hooks",
  icon: "🪝",
  description: "Daemon-native lifecycle hooks. Individual hook entries are edited directly in config.json.",
  groups: [
    {
      id: "hooks-master",
      title: "Hooks",
      fields: [
        cfg("hooks.enabled", "Enable hooks", "Master switch for all configured hooks.", {
          kind: "boolean",
          envVar: "CODEOID_HOOKS_ENABLED",
          default: true,
        }),
      ],
    },
    {
      id: "subprocess-env",
      title: "Subprocess environment",
      fields: [
        env("CODEOID_AGENT_ENV_ALLOW", "Extra env passthrough", "Additional environment variable names passed into every backend subprocess (escape hatch).", {
          kind: "string[]",
          advanced: true,
        }),
      ],
    },
  ],
};

export const SETTINGS_MANIFEST: SettingsManifest = {
  version: MANIFEST_VERSION,
  tabs: [general, sandbox, memory, fleet, claude, codex, geminiCli, antigravity, pi, opencode, openai, gemini, llamacpp, identity, frontends, hooks],
};

// ── Derived accessors ─────────────────────────────────────────────────────────

let flatCache: SettingField[] | null = null;

/** Every field across every tab/group, flattened. */
export function manifestFields(): SettingField[] {
  if (!flatCache) {
    flatCache = SETTINGS_MANIFEST.tabs.flatMap((t) => t.groups.flatMap((g) => g.fields));
  }
  return flatCache;
}

/** Look up a field by its client-facing `key`. */
export function fieldByKey(key: string): SettingField | undefined {
  return manifestFields().find((f) => f.key === key);
}

/** `providers.<backend>.command`: which program a backend runs, as the daemon's user. */
export function isBackendCommandKey(key: string): boolean {
  return /^providers\.[A-Za-z0-9]+\.command$/.test(key);
}
