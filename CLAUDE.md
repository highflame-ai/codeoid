# Codeoid

Identity-first remote control plane for AI coding agents. Powered by ZeroID.

## Architecture

```
codeoid start
  ├── Bun.serve() — HTTP + WebSocket server
  ├── ShutdownManager — cleanup registry, signal handlers, 30s grace period
  ├── SessionManager — rate limiting, session resume, scope enforcement
  │   ├── ProviderRegistry — pluggable backends (claude default; openai, gemini, codex, pi, gemini-cli, qwen, llamacpp, opencode)
  │   └── Session × N — each drives one provider backend (Claude Agent SDK by default)
  │       ├── ScrollbackBuffer — circular ring, replayed on device handoff
  │       ├── TranscriptStore — JSONL persistence, survives daemon restart
  │       └── AgentIdentityManager — ZeroID identities for agents + sub-agents
  ├── Web UI frontend (SolidJS, served at /ui, also Telegram Mini App)
  ├── Telegram frontend (embedded, direct SessionManager access)
  └── Slack frontend (embedded, Socket Mode: src/frontends/slack/, docs/slack.md)
```

### Plugin Architecture

Frontends implement the `Frontend` interface and get direct access to the
SessionManager — no network hop for embedded frontends.

```typescript
interface Frontend {
  readonly name: string;
  start(ctx: FrontendContext): Promise<void>;
  stop(): Promise<void>;
}

interface FrontendContext {
  manager: SessionManager;   // direct access
  store: Store;              // audit log
  auth: AuthConfig;          // ZeroID config
  httpServer: Server;        // mount custom routes
  host: string; port: number;
}
```

Register with `daemon.use(new MyFrontend())` — that's it.

### File Structure

```
src/
├── cli.ts                        # CLI entry: start, ls, new, attach, send, etc.
├── config.ts                     # Config: ~/.codeoid/config.json + env vars
├── daemon/
│   ├── server.ts                 # Bun.serve() — HTTP + WebSocket, frontend plugin host
│   ├── session-manager.ts        # Orchestrates N sessions, rate limiting, resume
│   ├── session.ts                # One session: drives a provider backend, retry, scrollback, permissions
│   ├── providers/                # Pluggable agent backends behind one SessionProvider interface
│   │   ├── registry.ts           #   ProviderRegistry + createDefaultProviderRegistry()
│   │   ├── interface.ts          #   SessionProvider contract
│   │   └── claude|openai|gemini|codex|pi|acp|qwen|llamacpp|opencode/  # one dir per backend (acp = Gemini CLI)
│   ├── store.ts                  # bun:sqlite — sessions + audit_log tables
│   ├── auth.ts                   # ZeroID JWT verification via @highflame/sdk
│   ├── agent-identity.ts         # ZeroID identities for coding agents + sub-agents
│   ├── scrollback.ts             # Circular ring buffer for device handoff replay
│   ├── transcript.ts             # JSONL persistence for session resume
│   ├── rate-limit.ts             # Per-user session creation + concurrency limits
│   ├── shutdown.ts               # Cleanup registry, signal handlers, grace period
│   ├── data-lock.ts              # One daemon per data dir: lock files taken at `codeoid start`
│   ├── held-writes.ts            # A file tool writing what the sandbox holds read-only (git structure, project settings), every backend
│   ├── sandbox/                  # OS sandbox for agents' commands (#448): providers (bwrap, seatbelt, docker), policy, per-backend confinement
│   └── index.ts
├── protocol/                     # re-export shims for @highflame/codeoid-protocol (packages/protocol)
│   ├── types.ts                  # Client<->Daemon message protocol
│   ├── scopes.ts                 # 18 permission scopes (source: packages/protocol/src/scopes.ts)
│   └── index.ts
├── frontends/
│   ├── types.ts                  # Frontend plugin interface
│   ├── index.ts
│   ├── telegram/index.ts         # Grammy bot, embedded in daemon process
│   ├── slack/                    # Slack app over Socket Mode (socket.ts) and the frontend (index.ts), docs/slack.md
│   └── web-ui/index.ts           # Serves the built SolidJS app (web/dist) at /ui, also Telegram Mini App
└── terminal/
    └── client.ts                 # WebSocket client, connects to daemon
```

## Tech Stack

- **Runtime**: Bun (native WebSocket, bun:sqlite, Bun.serve())
- **Agent backends**: pluggable via `ProviderRegistry` — Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`, default), plus OpenAI, Gemini, Codex, pi, the Gemini CLI, Qwen Code (`@qwen-code/sdk`), llama.cpp (`llamacpp`, opt-in), and opencode 2.2.5+ (one shared private server)
- **Auth**: ZeroID via `@highflame/sdk` (local JWKS verification)
- **Telegram**: Grammy
- **CLI**: Commander
- **Validation**: Zod

No native addon dependencies. Single `bun build` produces a 1.1MB bundle.

## Core Concepts

### Sessions
A session = one agent backend (the Claude Agent SDK by default; also Codex,
Gemini, OpenAI, pi, the Gemini CLI, Qwen Code, opencode, or a local llama.cpp server)
working in one directory.
Sessions are named, persistent, and daemon-owned. Multiple clients can
attach/detach simultaneously from any frontend.

### Auth Model (ZeroID)
Every connection requires a ZeroID JWT. Scopes are enforced per-message:
- `session:create` / `session:destroy` — lifecycle
- `session:list` — discovery
- `session:attach` / `session:watch` — connect to sessions
- `session:send` / `session:interrupt` / `session:approve` — interact
- `session:read` / `session:dispatch` — conductor fleet visibility + routing (agent identity)
- `fleet:read` — subscribe a client to the fleet board
- `fs:read` — read files under a session's workdir
- `settings:read` / `settings:write` — daemon configuration
- `pipeline:create` / `pipeline:read` / `pipeline:answer` / `pipeline:manage` — SDLC pipelines + packs

Delegation: users can share scoped tokens (e.g. read-only watcher) with teammates.
Revocation: kill a token -> immediately lose access.
Audit: every action attributed to a ZeroID subject in SQLite.

### Agent Identities
When configured, Claude coding agents and their sub-agents get ZeroID identities:
- Session agent registered on first `send()` (SessionStart hook)
- Sub-agents registered on spawn (SubagentStart hook), with delegated tokens
- Scope attenuation: sub-agents get a subset of parent's scopes
- Cascading revocation: deactivate parent -> all sub-agents revoked

### Turns and checkpoints
Every prompt, and everything the agent does in reply, belongs to one turn with a stable `turnId` (on each `SessionMessage`; listed by `session.turns`).
A message sent mid-turn joins the running turn.
At the start of each turn the working directory is snapshotted into a daemon-owned shadow git repo (`<transcriptDir>/checkpoints/<session>.git`, self-contained, never the user's repo; secrets and dependency dirs excluded; works without git).
The backend-neutral canonical history is persisted per session (`<id>.canonical.jsonl`) so forks, backend switches and stateless backends keep the conversation across a daemon restart.
It is the source of truth, and it doesn't depend on a provider's native session.
What a backend is handed on a fork, switch or rewind is chosen by `Session.#seedProviderFromHistory` (#387): `continueNatively` first — Claude and Codex fork their own conversation at the turn's recorded `native` point (stamped on each canonical assistant turn from `NormalizedTurnResult.nativeRef`), or take native history built from the canonical turns — then the transcript seed as the fallback.
A fork never takes over the background work its parent started (`src/daemon/fork-isolation.ts`).
`Session.primeFromFork` records a boundary (an ISO time taken before the seed) and the parent's task ids as foreign, both persisted in the meta's `forkIsolation` before the seed runs and validated when read back.
The Claude provider sets `CLAUDE_CODE_RESUME_SOURCE_ALIVE` to that boundary on a fork's queries, and removes any inherited value from every other session's, so the CLI's resume reconciliation ignores launches recorded before it.
The CLI keeps cloud-agent registrations in a sidecar (`<project>/<session>/remote-agents/`), not the JSONL; `continueNatively` clears a fork's native copy of the parent's before it is resumed (`clearInheritedRemoteAgents`), and refuses the copy (removing its JSONL) on a symlink, an id that isn't the fork's, or any error but a missing dir.
A foreign task the fork's backend still reports is stopped there and never woken on; one whose stop fails, or that is still listed three levels or 30s after its stop call resolved, stays listed as the parent's, being stopped, until it's gone.
A foreign settle arms a one-shot reminder (`Session#armForeignResult`, persisted as `forkIsolation.resultsPending`) that the result is the original session's, since the CLI may hand it to the fork's model; it rides the model's next input: pushed into a running turn, pushed first into a turn the backend starts on its own (`#adoptTurn`), or prefixed to the next prompt as the fork note is, and it is recorded in the canonical history.
Nothing is interrupted or refused for a foreign result, and a background shell the fork killed arms nothing (the CLI doesn't tell the model).
A kill is recognized from `#foreignStopAsked` (kept until the settle), since the CLI drops a killed task from its level before the "stopped" settle arrives.
`Session#send` reads the fork's notes again after its last await, so the note and the reminder each reach the model once, whether the prompt starts a turn or joins one the backend started meanwhile.
The Claude provider clears `#lastPushedContent` when it adopts a turn, so no recovery re-sends an earlier prompt into a turn nobody prompted.
Foreign ids not known to have finished (`deniedAgents`) have their tool calls denied first in the Claude provider's PreToolUse hook (`isForeignAgent`, fail-closed, audited at most once a minute per agent), again in its `canUseTool` and at the session's gate (`ToolApprovalFn`'s `agentId`), and their activity is never shown.
On a fork a stop-task call (TaskStop, KillShell, KillBash) is allowed only for the fork's own task or agent ids (`isOwnTask`) or a teammate of its own team; teammates of another team are denied, and every teammate is when `CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME` is set (team handling is best effort, likely inert under the SDK).
A target with whitespace around it is refused, never trimmed (`stopTaskTarget`), and the session's gate runs the provider's verdict again (`SessionProvider.foreignCallRefusal`) on an input a codeoid hook rewrote.
A foreign cloud agent (`remote_agent`) is never stopped from a fork, since stopping it archives the shared cloud session; it is only listed as the parent's.
The fork's first prompt carries a one-shot note when the parent had unfinished background work; it is spent only when the prompt reaches the backend, and a rewind past it re-arms it.

### Device Handoff
Sessions live in the daemon. Clients are stateless.
- **Scrollback buffer**: circular ring (5000 entries / 20MB) replayed on attach
- **Transcript persistence**: JSONL per session, user prompts written before API call
- **Session resume**: on daemon restart, meta files scanned, sessions rebuilt, scrollback restored
- **Lazy loading** (`session.lazyLoad`, default on): a resumed session holds its metadata only (`Session.prepareResume`: the log's next seq and a mark of each of its files, its newest canonical turn, the turn index) and loads its scrollback and canonical history the first time it is used, exactly as a resume loaded them: the load reads the files as they stood at resume (`LoadTranscriptOptions.asOf`: by identity and size, so whatever was appended since is left out, whatever its seqs; an old log's seqs can go back down), and `#seq` then continues past the highest seq loaded. A transcript that can't be read at start fails the session's resume (logged, left on disk), as before. A transcript, canonical log or turn index that can't be read at a later load fails that use (the session left unloaded, read again on the next). A canonical log that can't be read when the history loads at resume (`lazyLoad: false`, or a session loaded then) leaves the session running without it, as before, but never written over (`Session#historyUnread`): going back or forking from it is refused (`RewindError` `history_unavailable`), a whole rewrite of it is never written (a rotation, which empties it anyway, excepted), turns are still appended, and each use reads it again (`#rereadHistory`, not mid-turn). Entry points await `Session.ensureHydrated()` (one shared load): `SessionManager.handle` for any message naming a session (less `NO_HISTORY_MESSAGES`, less a caller without the scopes its handler needs, `HISTORY_SCOPES`, and less what a loop worker's guard refuses, `#refusedBeforeHistory`; while one waits, every later message naming that session waits behind it, `#historyGate`, so they run in arrival order; a prompt waiting is a preparing send, `Session.holdSend`, which the drain stops and waits out; a client gone meanwhile is detached after), `send`, and the async history readers; `#scrollback` / `#accumulator` are getters that load synchronously, logged, if anything reaches them first (`Session.syncHydrations`). A notice while unloaded is appended at the next seq and kept for the load (`#buffer`); a re-seed owed by a teardown waits for it (`#reseedAfterTeardown`). Sessions from before the canonical log or turn index, or with a fresh backing, load at resume.

Detach from terminal -> attach from Telegram -> same session, same context, scrollback replayed.

### Production Resilience

**Retry with fallback**: `session.fallbackModel` (`CODEOID_FALLBACK_MODEL`) is
handed to the Claude Agent SDK's `fallbackModel` option, so a 429 or 529
retries the turn on that model instead of failing it. There is no daemon-side
retry manager.

**Graceful shutdown**: cleanup registry runs in LIFO order on SIGTERM/SIGINT/SIGHUP.
Sessions drained: from its start no turn starts (a send is refused, a turn
the backend starts on its own is interrupted as it starts, no wake, recovery
or seed retry runs: `Session.beginDrain`); in-flight work is interrupted once
per turn, and every turn not yet recorded (one its owner, a routine or a loop
stopped just before included) is waited for until its end, spend included, is
recorded — a backend acknowledges an interrupt before the turn's result
arrives — but at most its backend's settle bound (`interruptSettleMs`,
`DRAIN_SETTLE_MS` 2 s; opencode 3 s), all sessions at once, then named in the
log and left; then, at once and at most `TURN_END_SETTLE_MS` (5 s), what
each turn's end started and doesn't await (`Session.turnEndWork`: the #448
git/settings-commit check's audit row and warning line, the end snapshot,
`after_turn` hooks) and the routine runs' final rows, spend included
(`RoutineService.settled`: a run waits as long as drain waits for its turn,
then records it, cost unknown if drain gave up on it); then the transcript
writes are flushed; polled at 10 ms backing off to 50 ms, bounded by drain's
10 s, never a fixed wait. Drain is one-way: the manager refuses sends after it.
A dispatch task whose start a stopping daemon refused goes back to the queue,
no attempt spent, and a stopped dispatcher claims nothing more. Store flushed,
WebSockets closed, frontends stopped. 30-second grace period before forced exit.

**One daemon per data dir**: `codeoid start` locks each dir the daemon owns
(`daemonOwnedDirs`: the database's, transcripts, opencode's database and data
dirs, memory's; each with what the settings put there) before anything is
opened (`acquireDaemonLocks`, data-lock.ts: a `codeoid-daemon.lock` made by
hard-linking a fully written file, with pid, host, machine id, boot, pid
namespace and start time). It is taken over only when its holder is provably
gone: hostname, machine id and boot id all the same where either side has one
(a machine id alone is shared by clones), the same pid namespace, and the pid
not running or reused (start time differs, macOS `ps` under fixed TZ/locale);
under a guard file (a dead start's guard is judged and cleared too), moved
aside and checked (put back, in place without hard links), with a log line.
Anything else refuses, naming the dir, the settings placing data there
(`XDG_CONFIG_HOME` separates a second daemon) and the lock file to remove.
The daemon checks every minute (`LOCK_CHECK_MS`) that its locks are still its
own and shuts down when one isn't (`onLost`). Read with O_NOFOLLOW, as a
small regular file; dirs it makes are 0700; every failure to create or write
one is a `DataDirLockError` with a named reason. Released by the `data-lock`
shutdown step (registered first, runs last), an `exit` handler, and interim
signal handlers until the daemon's own are installed (`signalsHandled`). Only the daemon takes it: tests and embedders
constructing `DaemonServer` pass none.

**Session limits**: none by default — parallel sessions are the point, so
`rateLimit.maxSessionsPerUser` and `rateLimit.maxCreationsPerHour` both default
to `0` (unlimited). Set them for a shared multi-user daemon. Automated spawning
is bounded where it originates instead (`dispatch.maxConcurrentWorkers`,
`workerToolBudget`, `failureLimit`).

**Permission correlation**: each approval request has a unique `approvalId`.
Clients respond referencing the specific request. Multiple concurrent approvals
supported. First response wins.

## Commands

```bash
bun run build        # bun build src/cli.ts --outdir dist
bun run dev          # bun --watch src/cli.ts
bun run typecheck    # tsc --noEmit
bun run test:e2e     # end-to-end: real daemon + web UI + CLI, scripted backend (e2e/README.md)
bun run lint         # biome check

codeoid start        # daemon + all frontends
codeoid ls           # list sessions
codeoid new <n> [d]  # create session (workdir required unless --worktree); --model, --effort <level>
codeoid attach <n>   # interactive attach (with scrollback replay)
codeoid ui [--no-open]  # the web UI; local mode: a one-time link that signs a browser in (the page never carries the token)
codeoid send <n> <m> # one-shot message
codeoid open <n> <file> [--output <path> | --stdout] [--force]  # an image from its workdir in the system viewer (raster only, by bytes); any file saved (docs/images.md)
codeoid interrupt <n>
codeoid approve <n> [--deny] [--pick N | --id <approvalId>] [--yes]
codeoid account ls|login <name>|add-key <name>|add-gateway|add-token|add-bedrock|default <name>|use <session> <name>|--follow-default|rm <name> [--backend <id>]  # accounts for every backend (docs/backend-accounts-design.md)
codeoid destroy <n>
codeoid new <n> <d> --sandbox auto|bwrap|seatbelt|docker|off [--network on|off|allowlist] [--allow-host h] [--docker-socket]  # the session's OS sandbox (#448, docs/sandbox.md)
codeoid sandbox providers | set <session> [provider] [--network …] [--[no-]docker-socket]  # what runs here; change a session's (widening asks its owner)
codeoid sandbox add|remove <session> <dir>   # another dir its commands write, as a workspace (adding asks its owner); codeoid new … --add-dir <dir> --project-root <dir> --no-project-roots
codeoid settings ls [filter] | get <key> | set <key> [value] | unset <key>  # the settings drawer from a terminal (docs/CONFIGURATION.md)
codeoid mcp config [--scopes observe|operate|full]  # MCP client entry for /mcp/control
codeoid mcp headers [--scopes …]                    # fresh bearer header (an MCP headersHelper)
codeoid mcp connections ls | approve <code> [--autonomous] [--git] [--unsandboxed] | permit <id> [--[no-]git] [--[no-]unsandboxed] | deny <code> | revoke <id>  # OAuth sign-ins to /mcp/control (a Claude connector, Duet; docs/mcp-control.md)
codeoid mcp reconnect <session> <server>            # redial a backend MCP server that's down (#389)
codeoid mcp refresh <session>                       # apply MCP servers changed in Claude's config (#395)
codeoid mcp approve <session> <server> [--path <f>] [--yes <fingerprint>]  # review, then approve a project's MCP server for every backend (#395)
codeoid mcp adopt <server> [--session <s>] [--url <u>]  # codeoid signs in to a server from Claude's config (#390)
codeoid mcp signin <server> [--callback-url <u>]        # sign in to an OAuth registry server
codeoid evidence <id> [--full]   # one recorded check: what ran, on which tree, what it found
codeoid loop start "<objective>" --workdir <dir> --check <cmd> [--test] [--wait]  # repair until the daemon's checks pass (docs/loops.md)
codeoid loop ls | show <id> [--events] | steer <id> <text> | pause | resume | cancel <id>
codeoid loop watch add --workdir <dir> (--branch <b>... | --my-prs) --ci "<check>[@app]: <cmd>" [--review] [--trust <login>]  # CI failures / review comments start runs
codeoid loop watch ls | show | poll | pause | resume | rm <id>
codeoid routine add <name> --prompt … [--cron|--every|--at] [--check <cmd>]  # scheduled agent runs
codeoid routine add <name> --loop --prompt … --verify "id: cmd" [--test] [--attempts N] [--attempt-minutes N] [--run-minutes N] [--budget N]  # start a loop (--check = gate, --verify = its acceptance checks)
codeoid routine ls | show | runs | run [--wait] | edit | pause | resume | rm | cancel <runId> | token | preview
codeoid worktree trust [dir] [--off] [--yes]  # trust the setup command of a repo's .codeoid/setup.yaml, pinned to its blob (docs/CONFIGURATION.md)
codeoid sandbox git connect [dir] [--remote r | --url u] [--token] [--pull-requests [--api-token]]  # agents' own git fetch/push reach this remote with your credentials (docs/git-gateway-design.md)
codeoid sandbox git ls | disconnect [dir] [--remote r | --url u]
codeoid workstream ls | show <id> | match [dir] [--workstream <id>] | import [--root <dir>]  # named lines of work, what a folder resolves to, a proposal from disk (docs/workstreams-design.md)
codeoid new <n> <d> --workstream <id> [--override]  # a session's home workstream; default: the folder's, else workstreams.default
codeoid mcp signin <server> --credential <id>        # a named OAuth slot: a second sign-in to one server (a workstream's own)
codeoid new <n> <d> --ref <workstream>[:<dir>]       # another workstream it may read (its folders read-only, its memory), by that one's share policy
codeoid workstream ref add|rm <session> <workstream>[:<dir>] | move <session> <workstream>  # references and moves (§5.3, §7)
codeoid secret ls | reveal <ws>:<fp> | forget <ws>:<fp> | promote <ws>:<fp> --as <id> | scrub [--dry-run]  # kept secrets; scrub older data (docs/secrets-and-memory-design.md)
codeoid approvals ls | add <rule> (--session s | --repository d | --workstream w | --everywhere) [--deny] | rm <id>  # saved approval rules (docs/approvals.md "Saved rules")
codeoid approve <n> --save session|repository  # approve, and keep the card's rule
codeoid federation hub [--machine-id <id>] | join <hub-url> [--machine-id <id>] [--label <l>] [--key] [--insecure] [--new-identity] | leave | status  # one fleet across machines (docs/federation.md)
```

`/mcp/control` (off by default, `mcpControl.*`) lets external agents drive
sessions over MCP. Every tool call is an ordinary `ClientMessage` run through
`SessionManager.handle`, so it shares the WebSocket path's verifier, scopes,
tenancy, and audit. Keep authorization in `handle`; the endpoint may only
narrow what is reachable, never grant. See docs/mcp-control.md.
A connection's own permissions (`git`, `unsandboxed`; `mcp_oauth_grants`, off by
default, `mcp.connections.permit` with the owner's undelegated token) are read
live: `unsandboxed` rides on `AuthContext.connection` (set only by
`McpOAuthServer.verifyAccessToken`) and lets `actionTarget` prompt that owner's
own autonomous sessions no enforced sandbox holds; `git` is asked by
`Session.gitWithheld` for a session's `createdByConnection` (docs/git-gateway-design.md §12).

Sandboxed agents open pull requests through the daemon (docs/git-gateway-design.md
§11): `open_pull_request` / `pull_request_status` (sandbox/pull-request-tools.ts, on
the `request_directory` server) → `SessionManager.#pullRequest` →
`Session.decidePullRequest` → git-gateway/github.ts, with a credential the owner
gave per remote (`--pull-requests`), only from a branch agents pushed. No other
GitHub call is made for an agent; add one only by name, with its own checks.

Federation (`src/daemon/federation/`, docs/federation.md, docs/federation-design.md): a hub (`FederationHub`, `/federation`)
aggregates satellites that dial it (`FederationSatellite`). ZeroID only (refused under `--local` at construction). A link
takes a machine identity's token: `fleet:replicate` alone, never delegated (`linkAuthRefusal`, at the upgrade and at
`federation.reauth`, which renews a link's token in place for the same identity and tenant). A satellite's key is
`federation.machineKey` (`codeoid federation join` registers the identity, machine-token.ts; `MachineTokenSource` refuses
a person's key). `SatelliteHost` (satellite-host.ts) answers the link from the daemon through `SessionManager.federationSatelliteDeps`,
for the link token's tenant only, a closed workstream's sessions and text left out. A hub assignment is queued on the
satellite's OWN dispatcher (`originTaskId`/`originGeneration` on the row, no conductor event, what it gives up on reported `blocked`, `createdBy`
prefixed `federation:` so the hub never picks what it reads as), so it runs as a local dispatch worker does (workdir,
backend, workstream judged at claim, `requireSandbox`); the host watches the row and reports it, and after a restart
hands the link what is still running or unreported (`dispatchOriginUnreported`, `adoptRunning`/`adoptReport`). Plain
`ws://` only to loopback, or with `federation.allowInsecureUpstream` to a private-network host (`isPrivateHost`; a name is
resolved and dialled by address, `dialUrl`). A hub's send is refused, at admission and again at claim, for a session that is
autonomous with no enforced sandbox, a collaboration child, a loop's worker or a closed workstream's (`#federatedSendProblem`);
its spawn for a closed home (`#federatedHomeProblem`); a satellite holds at most `MAX_HELD_ASSIGNMENTS`.

Loops (`src/daemon/loops/`, docs/loops.md) pursue an objective in their own
worktree until the daemon's own checks pass. `LoopService` is the controller:
it owns lifecycle, verification, and acceptance, reaches the daemon only through
the `LoopHost` seam (`loops/host.ts`), and schedules attempts only through the
dispatcher (`kind: "attempt"`). A worker's `loop_report` is a request to verify,
never a verdict. Every transition is a compare-and-set on the run's
`state_version`. loop.* is authorized in `SessionManager.#loopHandle`
(owner-only; session:create + session:send, plus session:approve to start).

**OS sandbox** (#448, docs/sandbox.md, docs/sandbox-providers.md): on by default.
Hard guarantees: (a) credentials and the hidden home unreadable; (b) nothing
outside the workspace, the session's temp dir and the sandbox caches writable;
(c) nothing a sandboxed command writes is run outside a sandbox by codeoid, a
backend CLI, or anything codeoid starts. NOT guaranteed: that the workspace is
safe to run after the agent touched it (it is code: scripts, tests, husky hooks
in a `core.hooksPath` inside it); the git-structure protection is defence in
depth, best effort, its known limits listed in docs/sandbox.md. At each turn's
end and at destroy a session warns when the repository's config, hooks (and
`core.hooksPath`'s), attributes or git-dir links changed (sandbox/git-watch.ts,
`Session#checkGitControl`, event `sandbox.git_changed`), and when a commit
newly reachable from a ref or HEAD changed project settings a backend runs
code from (`settingsCommits`, `Session#checkSettingsCommits`, event
`sandbox.settings_committed`): starting a Claude session trusts the
repository's committed settings, which the sandbox can't vouch for. In a
sandboxed Claude session the CLI's `EnterWorktree`/`ExitWorktree` are refused
in the PreToolUse hook and `canUseTool` (`cliWorktreeDecision`: the CLI runs
EnterWorktree without asking `canUseTool`); `--worktree` is codeoid's.
`src/daemon/sandbox/`: a `SandboxProvider` (types.ts: capabilities — isolation
tier, local/remote, mount/sync, stdio process, commands, argv wrap, enforced
network modes, platforms — `probe()`, `open(spec)` → `SandboxHandle` with
spawn/exec/wrap/close) per backend of isolation: `bwrap` (bwrap.ts, pure
`bwrapArgs`), `seatbelt` (seatbelt.ts, pure `seatbeltProfile`, paths as `-D`
params), `docker` (docker.ts, pure `dockerRunArgs`); registry.ts resolves
`auto | off | <id>` with cached probes. policy.ts builds the spec: the home
hidden whole (deny by default: a credential made or renamed in later isn't
there), shown back read-only by `sandbox.homeReadable` (home-readable.ts,
`DEFAULT_HOME_READABLE`: toolchains, git's settings; never a token file);
workspace + a private temp dir writable; the workspace's git repository
(`gitWorkspacePaths`, believed only in git's own back-linked layout): only
what a commit writes is writable, its git dirs bound at their own paths (no
rename), and what picks config, hooks or git dir read-only
(`SandboxSpec.readOnly`: `config`, `config.worktree`, `commondir`, `hooks/`,
`info/`, `modules/`, `remotes/`, `branches/`, `worktrees/` whole (the own
worktree git dir writable over it; Claude native: `denyAround`), a worktree's
`commondir`/`gitdir`, `.git` files, an empty `HEAD/` beside a plain `.git` at
the workspace top so an invalidated `.git` can't fall through to a planted
bare repo), made first where missing (a `commondir` of `.`); a submodule's git
dir (its `core.worktree` names it back) is the repository's (`gitLayoutOf`);
any other `.git` file is held read-only and said in the sandbox's limits
(`gitLayoutProblem`); a link among them makes the git dir read-only whole; `SandboxSpec.gitDirs` are
Codex's extra writable roots. The project settings agent CLIs run code from
(`PROJECT_CONFIG_DIRS`/`_FILES`: `.claude/`, `.mcp.json`, …; missing ones made
first, files as an empty config listed in `info/exclude`) read-only. File
tools that run outside the sandbox (Claude native's, LSP included, opencode's: plan
`fileTools: false`) are held to the sandbox's own spec at the gate in
autonomous mode (sandbox/host-file-tools.ts, `Session#outsideSandbox`, rounds 8, 9): a write
outside what it lets commands write, a read or search of what it hides, is
refused there, never asked (event `sandbox.refused`, audit
`session.sandbox_bounds_refuse`; the reason names the workdir and the temp
dir's real path; on Claude the PreToolUse hook routes it past allow rules,
`hostFileDecision`, only while `isAutonomous`); guarded and interactive
decide as on a session without a sandbox, the card's `sandboxNote` saying
"outside the sandbox's bounds" (`#hostBoundsNote`). The backend's own context
files stay its tools' (`SessionProvider.hostReadable`, `hostFiles`:
providers/claude/host-files.ts — memory, plans, agent memory as `.md`, its
`CLAUDE_CODE_TMPDIR` project dir and tasks/todos writable, user-tier agents,
commands, rules, CLAUDE.md, installed plugins' skills read; opencode's
`<dataDir>/tmp/opencode`); a search past a hidden path inside them runs where
the backend leaves it out (Claude: an autonomous query's Read deny rules,
`claudeSearchExclusions`) or, on opencode, where it is the user's own
`sandbox.hiddenPaths` in the workspace. A workdir below its repository's
top (a monorepo's package) gets the top as the sandbox's workspace
(`sandboxWorkspaceOf`; project settings held in each dir up to it,
`projectDirsOf`), the cwd unchanged. Such a tool writing the rest of the
repository's git dirs or `.git` files (`protectedWriteTargets`), or a
hard-linked file, asks while sandboxed (refused in autonomous mode;
`heldWriteOf` in held-writes.ts, `heldWriteDecision`); backends whose file
tools run inside the sandbox get neither. Toolchain caches point at
`~/.cache/codeoid-sandbox` (`SandboxSpec.env`, `toolchainCacheEnv`), set only inside a sandbox, never
for a CLI or what it runs outside one (Claude native: `claudeNativeEnv`, a
`CLAUDE_ENV_FILE` exporting them only under `SANDBOX_RUNTIME=1`); a link in
the allowlist leads only into the allowlist (never shows its target elsewhere
in the home). Hidden besides: config dir,
`daemonOwnedDirs`, the CLIs' logins and `registeredSecretLocations`
(secret-paths.ts), `HOME_CREDENTIAL_PATHS`, `$XDG_RUNTIME_DIR`, the daemon's
temp dir, `sandbox.hiddenPaths` (beats the allowlist); container sockets;
network. confinement.ts picks per (backend, provider): `native` (Claude's SDK
`sandbox` option, claude-native.ts: `denyRead` home + `allowRead`, paths
physical (`physicalOf`), its own `TMPDIR`/`CLAUDE_CODE_TMPDIR` per session
(`claudeTemp`); refused without socat on Linux, `claudeNativeProblem`; Codex
workspace-write inside codeoid's bwrap around the app-server), `process` (the
whole backend inside: pi, Gemini CLI, Qwen via a launcher, Claude/Codex under
Docker), `command` (opencode's shell shim), `no-shell` (HTTP backends). A
backend whose process is inside runs in a private copy of its home
(backend-home.ts `preparePrivateHome` into `SandboxRuntime.privateHome`,
afresh each start: its refreshable login a private copy written back on its
handle's close, `withLoginsSynced`, only its token fields into the real
file's content (`refreshedLogin`: anything else changed is refused and said on
the session, `SandboxRuntime.warn`), over an unchanged real one; conversations the session's own, `SandboxRuntime.stateDir`, removed
on destroy; code read-only, small files copied), never its real home
writable; its handle is closed when its process ends. session-sandbox.ts: `SessionSandbox` (setting
over `sandbox.*`, `resolveSandbox` → `SessionInfo.sandbox` with `enforced`,
`/` as a workspace unavailable, lazy 0700 temp dir, handles, launchers, the git shim;
refreshes serialized, a `set` during one re-resolves) and
`ProviderSessionInit.sandbox()` hands the `SandboxRuntime` to the backend
(`runtimeFor`: the last resolution stands until a changed setting's replaces
it, never nothing in between). `Session.setSandbox` only while idle (no turn,
approval, dialog or background work); a process backend that ran is
restarted, and until then a turn needing the sandbox is refused; the widen
confirm is answered by the owner's own token only (`requestUserInput`
`ownerOnly`). A wider-than-default sandbox at create, fork/compare or loop
start needs session:approve, an undelegated token, and (fork) the parent's
owner (`#widerSandboxRefusal`); `sandbox.*` settings refuse delegated tokens.
root.ts: one private dir per daemon, made at `codeoid start`, for temp dirs,
private homes, launchers and every temp entry of the daemon's own
(`daemonTempDir`: sign-in homes, check artifacts, loop index, pi's bridge),
hidden from every sandbox (Claude's own, which keeps the host's `/tmp`, too).
A backend CLI that runs outside the sandbox finds codeoid's `git` first on its
`PATH` (git-shim.ts): Claude native's (`SandboxRuntime.gitShim`) runs the real
git inside the session's command sandbox, offline, with a fresh `/tmp` per
git (`SandboxSpec.privateTemp`) and the CLI's worktree dirs writable
(`cliWorktrees`), its Bash commands' `PATH` without it (claude-native.ts's env
file; the CLI's `PATH` absolute entries only); opencode's server's, and one
whose provider is gone, run git defused (BASE_OVERRIDES appended to the
caller's `GIT_CONFIG_COUNT`, agent-scope drivers and helpers reset by name in
the repository the caller's `-C`/`--git-dir` names, `attr.tree` empty, no
nested repository gone into: `SUBMODULE_OVERRIDES`). Either way git's
environment is an allowlist (`SHIM_ENV_NAMES`), never the caller's credentials. In local mode no route hands the token to a loopback
request (a sandboxed command is one): the web UI exchanges a one-time code
from the banner's link or `codeoid ui` (`LocalUiLinks`, `/ui/local-session`).
The daemon's own git in a repository an agent can write runs with
`safeGitEnv` (git-env.ts): no hook (the hooks dir's or `hook.<name>.command`, off per event), fsmonitor, alternates' ref command, signing or signature check, editor, pager, git-protocol proxy, auto gc (each config key `git help -c` lists as running a program; git-env.test.ts's table); drivers and
credential helpers from agent-writable scopes reset to the user's own;
https/ssh only. `protectedAncestors` → `SandboxSpec.pinned`:
dirs between a writable root and a hidden path in it can't be renamed (bwrap
self-bind, Seatbelt `literal`, Docker self-mount), still writable inside
(Claude's `denyWrite`: the subtree). Docker binds are `--mount` with CSV
quoting; a launcher names no container; each handle labels its own. Loop acceptance checks run in the loop's sandbox (`openCheckSandbox`,
evidence `isolation: "sandbox"`); routine gate checks don't (they need the
owner's credentials).
Fallback: `Session#sendInner` refuses an autonomous / unattended / `requireSandbox`
(routine, loop, dispatch worker) turn while `sandboxRefusalOf` says so;
set_mode autonomous and loop.start refuse up front; interactive runs, and every
card carries `sandboxed`/`sandboxNote`. A run-outside request
(`asksOutsideSandbox`: Claude's `dangerouslyDisableSandbox`, `codex_permissions`)
asks in guarded and interactive mode and is refused in autonomous mode, routed
past allow rules by the PreToolUse hook;
`SandboxNetworkAccess` follows the session's network. `session.set_sandbox` is
owner-only; widening is a confirm on the session (`widens`), never on an
unattended turn. Forks and collaboration children inherit the setting.
Worktrees (sandbox/worktrees.ts, docs/sandbox.md "Git worktrees inside the
sandbox", #448 round 10): `<common>/worktrees/` is writable, bound at its own
path; a session writes only its own folder of each worktree location
(`<repo>-worktrees/<folder>`, `<root>/<repo>/<folder>` for
`sandbox.worktreeRoots`; nothing made inside the checkout, an existing
`.worktrees/` held whole for a session there; `sessionFolderName`: its name
and short id, found again by the id after a rename or restart;
`SandboxSpec.worktreeFolders`, Codex's roots), the rest of a location
read-only (shown read-only, but not on Claude native, whose CLI would lay it
over the folder); told to the agent in the system prompt
(`worktreeFolderNote`). The folder is made only in a repository and removed
while empty, with an emptied `<repo>-worktrees/` (`SessionSandbox.tidyFolders`
at a turn's end with no background work and no wrapped backend, and at
close; `prepareFolders` at the next turn's start). Every admin dir the
session didn't make is held whole at spec build; a worktree added or removed
never rebuilds the spec (#448 round 11: it would rebuild a Claude query).
Instead `WorktreeEntryGuard` (worktree-entries.ts) checks every admin dir
against git's layout at spec build, turn end and destroy
(`SessionSandbox.checkWorktreeEntries`): not a link, `commondir` the common
dir, no `config`/`hooks`/`info` (but sparse-checkout), `config.worktree`
empty or the user's, `gitdir` naming a checkout that names it back (the
back-link found by scanning the locations, beside the main checkout and the
last record, never the tampered file); restores what is certain (moved aside
into `<common>/codeoid-held-worktrees/`, never deleted), removes a link and
says the rest; Session says it (`sandbox.worktree_entry`) and audits
(`session.worktree_entry_restored`/`_unrestored`). Own = first seen checked
out in the folder and claimed by no other checkout, recorded per entry inode
(`ownWorktreeEntries` to the spec). `worktreeRootProblem` refuses a root at
config load (`/`, home, a dot dir of the home, `~/Library`, the config dir, a
system dir; case-folded on macOS), again where a relative one leads, and one
inside the checkout; a missing root is made only beside the repository
(`worktreeRootNotes` says the rest). The end-of-turn look covers the
folder's `.git`s (`GitControlOptions.ownFolders`) and treats admin dirs as
groups (a new plain one or a removed one isn't news). Docker access
(`sandbox.docker.socket`, a session's `dockerSocket`, off by default):
`dockerSocketPaths` → `SandboxSpec.dockerSockets` + `DOCKER_HOST`, a widening
in `widens` (so create/fork/routine/loop/set_sandbox authority follows),
autonomous owner-only; every card `sandboxDocker` ("sandboxed, Docker access"),
the chip amber (`DOCKER_ACCESS_WHY`); Claude native needs `allowAllUnixSockets`
on Linux (its seccomp blocks unix sockets otherwise), so there the host's
`/tmp` and `/var/tmp` are denied too (`HOST_SHARED_TEMP`) and what stays
reachable is said (`CLAUDE_ALL_SOCKETS_NOTE`); a socket the user can't
connect to isn't counted. Every other runtime's socket (libvirt, LXD, Incus,
containerd, …: `containerSocketPaths`) and the system bus and screen's dir
(`HOST_SOCKET_DIRS`) are hidden in every sandbox; local services' sockets
(Postgres, MySQL, Redis: `localServiceSocketPaths` → `SandboxSpec.serviceSockets`)
when the network the session asked for is off or an allowlist.

Working across repositories (sandbox/project-roots.ts, dir-rules.ts, request-directory.ts; docs/sandbox.md
"Working across repositories"): `sandbox.projectRoots` (default `@parent`: the parent of the repository's main
checkout, `defaultProjectRoot`; none outside a repository, the home or a temp dir falls back to none, said; never
the host's temp dir or in it, `projectRootProblem`) are shown read-only (`SandboxSpec.projectRoots`, in `reexposed`),
the hidden list hidden inside and `projectRootSecrets` (credential files by name or content anywhere in a root and in the
worktree locations shown, every git config git reads with a credential: `gitDirSecrets`, bare, `modules/**`,
`worktrees/*`, includes, a store; not the session's own; bounded per root, a root past it not used: fail closed, said;
looked through once per resolution, `projectRootSecretsAsync`, reused by its specs: `rootScan`); a root named through
a link is used by its real path. `SessionSandboxSetting.addedDirs` are kept by their real path when granted
(`canonicalAddedDirs`, `addedDirReal`) and dropped at a build when that no longer is a directory reached through no
link (`stillRealDir`; `Session#sayDroppedDirs`: said, audited, out of the setting), writable, each a workspace to
`buildSandboxSpec` (its `gitWorkspacePaths`, `projectConfigPaths`, worktree folder, a `WorktreeEntryGuard` per
repository; every repository, bare git dir and settings dir inside it, `nestedControl`, bounded: past it refused /
left out) and to `protectedWriteTargets` and the end-of-turn git look (`#checkAddedGitControl`); validated by
`addedDirProblem` (`sandboxDirProblem`'s refusals, what the sandbox hides, a PATH entry, a git or settings dir or one
in it, `controlDirProblem`). Adding a dir or a root `widens()`. `session.sandbox_dir` (owner, undelegated, owner-only confirm; remove narrows) and the agent's
`request_directory` (`Session#requestDirectory`: guarded/interactive an owner-only confirm with the reason,
autonomous (an unattended run's too) only `autonomousGrantProblem`'s: a repository or a dir in one strictly under a
root, by a path with no link, never another session's or codeoid's checkout (`checkoutOverlap`, SessionManager's
`sandboxCheckouts`; the owner's card warns), else refused; what the agent added itself (`agentDirs`) keeps a root's
credential hiding, the owner's are the session's own (the card says so); guarded unattended refused; in-process on Claude/Qwen, pi's bridge,
`/mcp/sandbox` loopback with a per-session token for Codex/Gemini CLI/opencode; `isRequestDirectoryTool` skips the
gate card). A dirs-only change (`onlyDirsChanged`) leaves the runtime until `Session.ensureSandbox` applies it at a
turn start with no turn, approval or background work (`dirsPending`, `SessionSandboxInfo.pendingDirs`), then
`#restartForSandboxDirs` restarts a process backend. Claude native shows a root around what is writable
(`readAround`: its CLI binds allowRead after allowWrite), never a link in it (it would show the target) nor an entry
that is hidden (an `allowRead` equal to a `denyRead` wins; one strictly inside stays denied, checked on the real CLI). `homeWorkspace`: the chip says "sandboxed: workspace is
your home — only credentials are protected".
Every path a session uses goes through one module, sandbox/pinned.ts (#448 rounds 13, 14, docs/sandbox.md
"Pinned paths"). Every path a sandbox binds by name (workspace, workdir, added dirs, roots, worktree folders and
locations, writable git/state/cache dirs, temp dir, `readOnly`, `pinned`, `heldInPlace`) is pinned (`SandboxSpec.pins`,
`pinOf`): real path and `dev:ino` (a held file, a codeoid-made folder: links only), the workspace's and the workdir's
taken once (`SessionSandboxSetting.pins`, daemon-kept), the rest at each build; bound as pinned, never `realpath`'d at a
launch (`boundPath`: only hidden paths, the allowlist, sockets are resolved); checked at every `buildSandboxSpec`,
every `LocalSandboxHandle.wrap` and again in the launched argv (`pinGuardArgv`, one `stat`: a launcher checks at each
run), in `claudeSandboxSettings`, and at the gate (`Session#sandboxPinRefusal`, all of the gate spec's pins); a changed
one refuses, never followed. Held in place (mount points; Seatbelt `literal`): dirs between nested writable roots
(`nestedRootAncestors`), and (`SandboxSpec.heldInPlace`, `heldAncestors`) the workdir and its way up to the
workspace and every dir between a writable root and a held path (a package's `.claude/`); Claude native leaves those
to the CLI, which binds them itself (real-CLI test). The daemon's own work in the workdir (checkpoints, rewind,
`rollFilesTo`, fork creation and setup, `fs.read`, MCP config reads, end-of-turn git looks) takes
`Session#pinnedWorkdir` (`PinnedDir`: `inPinnedDir` checks before and after, git with it as cwd and
`GIT_WORK_TREE=.`); a change refuses, said (`workdir.changed`) and audited (`session.workdir_changed`). Daemon-side
makes go through `makeAt`/`makeInPinned`/`replaceInPinned` (O_EXCL|O_NOFOLLOW), removes through `removeEmptyDir`.
`src/tests/pinned-paths-static.test.ts` fails on a direct fs/spawn/cwd/`GIT_WORK_TREE` use in sandbox/, session.ts
or checkpoints.ts without a `// paths: <why>` comment. An agent's own grant that another session comes to share is
let go at the next turn (`Session#dropSharedAgentDirs`).

Shell commands are approved by risk (#431, docs/approvals.md): `src/daemon/shell/`
parses a command line with tree-sitter-bash (WASM, vendored `tree-sitter-bash.wasm`;
the daemon loads it at start, so the gate judges synchronously and the approval
card always matches the decision), and `src/daemon/risk/` gives it a level. The
levels are guidance, not a sandbox: high and not-understood commands ask in guarded
mode and a recognised credential path is refused in every mode, as a best effort. Low is a strict
allow-list (`notLow` in shell-risk.ts); keep it one, never widen it by rules.
On Claude the PreToolUse hook routes high and not-understood ones to the gate past any allow rule.
Autonomous mode never waits on a person: the OS sandbox (#448) is its boundary (it doesn't start without one that runs, or the owner's own off). So in autonomous mode a shell command of any level runs (`#riskAsks` is false there; the level goes to the audit, `session.auto_approve … risk=high`), and a write runs where the sandbox lets it land (a host-side file tool beyond its spec is refused there, `#outsideSandbox`). What the sandbox can't be left to hold is refused at once, never asked (`Session#autonomousRefusal`, shared by the gate and the tool_start card; `#refuseAutonomous`: the reason to the agent and on the card, an info line `autonomous.refused`, audit `session.autonomous_refuse kind=…`, no budget spent): `unsandboxed` (`#unsandboxedRequest`), `held_write` (`#heldWrite`), `claude_settings` (`#writesClaudeSettingsOnNamedAccount`), `credential_dir` (a secret-path `ask`, or a shell risk carrying one on a session that isn't sandboxed: `ls ~` runs inside one), `unresolved_path` (`isUnresolvedPathTool`). Credential reads stay refused in every mode. Elicitation tools and fleet send-class dispatch still ask (so they are all an unattended run parks on). When the budget runs out (park) the session reverts to guarded and says so (`#noteAutonomousBudgetSpent`: info line `budget.spent`, `SessionInfo.autonomousBudgetSpent` until a mode is set, `modeSummary` in `codeoid ls`). Guarded and interactive are unchanged. `approvals.askOnUnknown` is inert. Relative paths are judged from the cwd the backend reports (`ToolApprovalFn`'s `shellCwd`: Claude's PreToolUse hook `cwd`, kept for every tool, since the CLI resolves Bash's targets and a Grep/Glob relative `path` from its persisted cwd; null = unknown, asks). Claude's `Monitor` command is a shell call, `PowerShell` never understood. Claude's CLI gets `CDPATH=` and opencode's shells have none, so a bare `cd` goes where the shell reader places it. Codex autonomous asks nothing (#442).
A command that could read another process's environment (a `/proc/<pid>/environ` however written, what a search of /proc hands on, `ps` unless its options and the line's variables prove it shows none) is refused as a credential read on every backend, failing closed (`refuseEnvironRead`, shell-risk.ts); a word's possible values are its `shape` (parse.ts).

Workstreams (`src/daemon/workstreams/`, docs/workstreams-design.md): a session's
home workstream is decided once by `WorkstreamService` (`forCreate`: explicit >
folder match > `workstreams.default`; `forResume`: a stored binding sticks, a
pre-workstreams session is homed once by its folder, `source: "migrated"`) and
kept by the Session in `TranscriptMeta.workstream`, written in BOTH meta saves
and validated when read (`readWorkstreamBinding`). Matching is pure
(`match.ts`: an exclusive claim outranks a suggestion, then the most specific
RULE wins, never the match location; a path rule beats a remote rule;
`upstream`-only matches only suggest); `folder.ts` reads a repository's remotes
from its git config without running git (non-blocking opens: a planted FIFO
must not hang the daemon) and gives a folder's two spellings only — as given
and real — never links found by scanning; spellings that disagree leave no
home. A stored binding that is malformed fails closed (`source: "none"`), never
re-matched; the resume pre-pass (`forResume`) lets forks and children inherit,
and the decided home is written with `TranscriptStore.patchMeta` after resume
succeeded, touching no other field. Every `new Session` site in SessionManager passes
`#workstreamOpts(...)`; children and forks inherit, the conductor's is reserved.
With no workstreams configured no binding exists and nothing changes.
W1: `credentials[]` (ids and kinds, never values) behind a `SecretStore`
(`credentials/store.ts`: env-file `CODEOID_CRED_<ID>`, or a read-only dir).
A home's env and git identity reach the backend via `Session` `workstreamEnv`
(merged under `extraEnv`; `GIT_IDENTITY_ENV` is the only `GIT_` exemption).
Isolation (`isolateGlobalServers`): `WorkstreamService.grantFor` → `McpGrant`,
applied by `SessionMcpView` (`applyGrant`) for every backend; Claude runs
`strictMcpConfig` with every server bridged to the hub (oauth-bridge.ts);
CLI backends mount natively only `secretFree` servers and reach credentialed
HTTP ones through the relay, whose binding carries the session's view; a
server's named credential is a REFERENCE on its transport, resolved by
`upstreamFetch` per request. The hub's `setPermit` (G4) checks every list and
call against the live grant. Overrides: `OverrideTokens` (G3); the folder
record is `workstream_folders`. OAuth slots: `mcp_oauth_credentials.credential`
in the key, `withSlot`/`slotOf` in mcp/oauth.ts.
W3 (under isolation): the read fence `WorkstreamService.fenceFor` (home's and
references' folders, every other workstream's as `foreign`; folders from
`workstreams/folders.ts` and recorded homes), read live by Session through
`workstreamFence(binding)`: the sandbox's project roots and `extraHidden`
(`SessionSandbox` `workstreamDirs`), the gate's `workstreams/gate.ts`
`fenceRefusal` in every mode (and Claude's PreToolUse hook), and recall
(`MemoryEngine.scopeSession`; `episodes.workstream_id`). References
(`WorkstreamBinding.references`, `readFrom`) by the read workstream's `share`
(`referenceVerdict`), moves by `moveVerdict`; `session.add_reference` /
`remove_reference` / `set_workstream` in `#sessionWorkstreamEdit`,
`Session.setWorkstream`; the env, grant and fence closures take the binding,
so a change applies at the next turn.
W4: the conductor's fleet tools name each result's workstream and take a
`workstream` filter; `FleetDeps.textWithheld` keeps a `closed` workstream's
episode text out of fleet_find / fleet_summary / fleet_recall and the dispatch
digest. `fleet_spawn.workstream` → `checkWorkstream` (`#fleetSpawnHome`) before
queueing, `dispatch_tasks.workstream` judged again at claim; send-class cards
carry `targetWorkstream` (`#fleetCardWorkstream`). `workstreams/egress.ts` is
the egress stub.

Secrets (`src/daemon/secrets/`, docs/secrets-and-memory-design.md §2): what a
session stores, shows and hands on never holds a secret's value. `SecretService`
(made only by `codeoid start`, `DaemonConfig.secretsConfigDir`; tests and
embedders get none) holds `KnownSecrets` (exact values from every place codeoid
keeps one, `addDaemonKnownSources`) → `‹credential:<label>›`, and the detector
(`detect.ts`) → `‹secret:<kind>:<hmac8>›`. Applied in Session at
`#persistAndBuffer`/`#commitStreamed` (`#scrubMessage`), tool_start
(`#recordedToolInput`, by `verdict.ts`'s keep / withhold-output /
withhold-written / drop) and tool_complete (before hooks; not a `redacted`
mark), live deltas (`StreamScrubber`), the canonical history
(`CanonicalHistoryAccumulator.scrubTurn`), `MemoryEngine.scrubText`, share
packs, and MCP results in the hub (`setResultScrub`, `secrets.beforeModel`).
Detected values are dropped unless the workstream says `captureSecrets: "vault"`
(`CapturedSecretVault`, `captured_secrets`); `secret.*` is owner-only and audited.

Saved approval rules (`src/daemon/approval-rules/`, docs/approvals.md "Saved rules",
docs/secrets-and-memory-design.md §4.1): `rules.ts` is pure (parse, match, propose;
`commandCoverage` in shell-risk.ts says per simple command whether it is a plain read,
a `cd` into the workspace, where it runs and whether its redirects only read);
`ApprovalRuleService` keeps an owner's rules (`approval_rules`, per tenant and
owner; scope session / repository = `workspaceId` / workstream / everywhere).
`Session#ruleVerdict` runs in the gate after every refusal: deny refuses in every
mode (`#refuseByRule`; on Claude also in the PreToolUse hook, `approvalRuleRefusal`,
before the CLI's own allow rules), allow is one more disjunct of `autoApprove` in
guarded mode only, for a low/medium line with no credential path and a known shell
cwd. Cards propose `verb:*` for build/test verbs only, else the exact command;
deny rules match words in order past options and are a best effort. The card's `ruleOffer`
(`#ruleOffer`), and `session.approve` `save` → `Session.saveApprovalRules`
(owner's own token, rules worked out again from the gated input) before the
approval settles; `approval_rules.*` in `SessionManager.#approvalRulesHandle`.

Images (docs/images.md): `fs.read` judges an image from its bytes (`sniffImageType` in packages/core images.ts:
PNG/JPEG/GIF/WebP always base64, with `mimeType` and the header's pixel size) and marks a `.svg` name over an `<svg>`
document `image/svg+xml` (sent as text). The web shows every image only through `<img>` with a `data:` URL built
from re-checked bytes (`rasterDataUrl`, `svgDataUrl`), never SVG as markup. Image blocks in a tool result (every
backend's shape: `toolResultImages`, src/daemon/tool-images.ts) ride `tool_complete.images` unjudged; Session admits
them (`admitToolImages`: sniffed type, `TOOL_IMAGE_MAX_*` caps, a header size within `drawableSize`) onto
`ToolCompletedState.images` only when the output's verdict is keep, the secret scrub left its text unchanged and no
tool_result hook rewrote it (the hub drops a result's images when its scrub changed the text). They are never in the
canonical history, memory or a share pack (`withoutToolImages`, also on import).
`codeoid open` (src/terminal/open-file.ts) hands only a sniffed raster image to the OS opener, under a name it makes.

Routines (`src/daemon/routines/`, docs/routines.md) run sessions on a schedule
or an API call. `RoutineService` owns the scheduler and runs; it reaches
sessions only through the `RoutineHost` seam that `SessionManager` implements,
and every routine.* message is authorized in `SessionManager.#routineHandle`
(owner-only, no scope of its own: session:create + session:send for
everything but preview, plus session:approve for an autonomous routine, one
with a check, or one that starts a loop; changes are refused to delegated tokens). The fire claim is a compare-and-set on
`next_fire_at`, which is the only scheduler lock. A loop routine (`spec.loop`)
starts a loop run through `RoutineHost.loops` after its gate; its routine run
follows the loop (`loopRunId`) without holding a run slot and ends with the
loop's outcome.
A loop that ends blocked after trying is `needs_attention` there, and for a loop routine that counts toward the failure pause.
`#followLoops` runs at the start of every tick and on every loop end or cancel (`notifyOwner` kind `cancelled`); without a loop port it fails the following runs.
A loop routine's run is set `running` before `port.start`, and `RoutineService.start` relinks a run whose loop started before the run recorded it (`RoutineLoopPort.inProgress`, owner-scoped, and only when the loop's trigger names that run's routine); the routine's `notify` policy decides a routine-started loop's pushes (`loopMayPush`).
`delete` marks the routine in `#deleting` before its first await, and `fire`, `#fireScheduled`, `#admit`, `#drainQueue` and `#startLoopRun` refuse a routine being deleted.
`RoutineWire.lastOutcome` (`RoutineStore.lastOutcome`) is the newest run with an outcome by `ended_at`; anything meaning "how is it doing" reads it, not `lastRun`.
The API fire reply (`routines/http.ts`) gives a generic reason, never the run's own (it can name a loop run).
A loop cancel re-reads the worker's spend after the worker stopped (the host's `interruptWorker` waits, bounded, for the interrupted turn to drain: `Session.turnDrained`) and only then notifies.
A pinned vouch (`trustHead` record) takes full commit ids only, and its moved-head refusal carries `response.error` `detail` (`head_moved`), which `RequestError` in packages/core keeps.
The web never vouches unpinned (not on create either) and never pre-fills a vouch from an untrusted head.
The web's automation stores reset on an identity change (`web/src/state/automation-identity.ts`, keyed by `identityKey`), not on a new connection, so a routine token shown once survives a reconnect and is shown only to the identity that asked.

## Config

```bash
CODEOID_API_KEY=zid_sk_...           # ZeroID API key (or run `codeoid login`)
ZEROID_URL=highflame                 # issuer: preset (highflame | highflame-dev | local) or URL
                                     #   default: highflame (Highflame SaaS); iss is pinned to it
ZEROID_ISSUER=                       # override the expected `iss` claim (default: resolved ZEROID_URL)
TELEGRAM_BOT_TOKEN=...              # Optional: enables Telegram frontend
TELEGRAM_ALLOWED_USER_IDS=123,456   # Required with bot token
CODEOID_SLACK_APP_TOKEN=xapp-...             # Optional, with CODEOID_SLACK_BOT_TOKEN and CODEOID_SLACK_ALLOWED_USER_IDS: the Slack frontend (docs/slack.md)
CODEOID_MCP_CONTROL_ENABLED=false   # mount /mcp/control (docs/mcp-control.md)
CODEOID_MCP_CONTROL_ACTIONS=false   # also allow create / send / interrupt / destroy there
CODEOID_MCP_CONTROL_OAUTH=false     # OAuth sign-in there for a Claude connector (Duet), with CODEOID_MCP_CONTROL_PUBLIC_URL=https://… (docs/mcp-control.md)
CODEOID_ROUTINES_ENABLED=true       # scheduler + routine commands (docs/routines.md)
CODEOID_DEFAULT_EFFORT=             # thinking effort for new sessions: off|minimal|low|medium|high|xhigh|max (docs/thinking-effort.md)
CODEOID_SANDBOX=auto                # OS sandbox for agents' commands: auto|bwrap|seatbelt|docker|off (docs/sandbox.md)
CODEOID_SANDBOX_NETWORK=on          # on|off|allowlist (CODEOID_SANDBOX_ALLOWED_HOSTS); hiddenPaths: CODEOID_SANDBOX_HIDDEN_PATHS
CODEOID_SANDBOX_DOCKER_SOCKET=false # let sandboxed commands reach the container runtime (root-equivalent; docs/sandbox.md)
CODEOID_SANDBOX_WORKTREE_ROOTS=     # more worktree locations (csv): <root>/<repo>/<session folder>; never ~/.config, ~, /
CODEOID_SANDBOX_PROJECT_ROOTS=@parent # readable roots (csv): @parent = the repository's parent; [] none; never ~, /
CODEOID_FEDERATION_ROLE=standalone  # standalone|hub|satellite; with CODEOID_FEDERATION_UPSTREAM, _MACHINE_ID, _MACHINE_KEY, _ALLOW_INSECURE (docs/federation.md)

# Claude auth: uses your existing `claude login` session (Pro/Max subscription).
# No ANTHROPIC_API_KEY needed if you're logged in via Claude Code CLI.
# Falls back to ANTHROPIC_API_KEY env var if not logged in.
```

### Qwen backend (Alibaba)

Qwen Code runs in-process via `@qwen-code/sdk`, which bundles the CLI it drives
— nothing to install. Both credential paths work; `providers.qwen.authType`
picks one, and omitting it auto-detects (a `~/.qwen` login wins over the key).

**Subscription** — run `qwen` once to log in with a qwen.ai account. Tokens
live in `~/.qwen/oauth_creds.json` and never transit codeoid.

**API key** — set `OPENAI_API_KEY` in `~/.codeoid/.env` and point
`providers.qwen.baseUrl` at the right gateway:

| Preset | Use for |
| --- | --- |
| `dashscope-intl` | Model Studio pay-as-you-go keys (international) |
| `dashscope-cn` | Model Studio pay-as-you-go keys (China) |
| `bailian-plan-intl` | **Plan-specific keys (`sk-sp-…`)** from the Bailian token-plan |

The last one matters: a `sk-sp-` plan key is rejected by the standard DashScope
hosts with `invalid_api_key`, which is a confusing failure to debug. Plan keys
also expose a broader catalog than Qwen alone (`qwen3.8-max`, `glm-5.2`,
`deepseek-v4-pro`, …) — set `providers.qwen.model` to pick one.

```json
{
  "providers": {
    "qwen": {
      "authType": "openai",
      "baseUrl": "bailian-plan-intl",
      "model": "qwen3.8-max"
    }
  }
}
```

codeoid forces `permissionMode: "default"` so every write routes through the
approval gate — qwen-code's own `auto` mode would silently auto-approve edits
and shell commands.

**Known gap — read-only shell commands bypass codeoid's gate.** qwen-code's
`resolveDefaultPermission` runs `isShellCommandReadOnlyAST(command)` and
auto-allows anything it classifies read-only, without ever raising a
permission request. Measured on this backend: `rm -f …` gates, but
`echo hello`, `cat /etc/hostname`, and `cat ~/.codeoid-decoy-secret.txt` all
executed **ungated** — including reads outside the workdir. So on the qwen
backend an agent can read any file the daemon user can (`~/.codeoid/config.json`,
`~/.ssh/…`) without `canUseTool` firing.

This is a property of the backend, not of codeoid's gate: codeoid cannot
intercept a tool call the CLI never asks about. The classifier layer is
documented in qwen-code as not overridable by permission mode, so the only
blunt mitigation available today is `excludeTools: ["run_shell_command"]`,
which removes shell capability entirely. `buildQwenEnv()` closes the adjacent
env-var vector, but NOT this one.

Audited against `gemini-cli` 0.50.0 (qwen-code is a fork of it): the gap looks
**qwen-specific**. Its bundle has no `isShellCommandReadOnlyAST` /
`resolveDefaultPermission`, and its shell `shouldConfirmExecute` has no
content-based read-only bypass — the only auto-allow paths are the policy
engine (`getMessageBusDecision`), YOLO mode, and sandbox policy, none of which
codeoid enables. That check is STATIC only; the live ACP confirmation was
blocked on expired `~/.gemini` OAuth (re-run `gemini` interactively to redo it).

Onboarding: `codeoid login [key] [--zeroid <preset|url>]` verifies the key via a
token exchange and writes `apiKey` (+ `zeroidUrl` if `--zeroid` given) to the
config file. The shipped default issuer is the Highflame SaaS, so a hosted user
just needs a key from Studio's Code Agents screen. `ZEROID_PRESETS` +
`resolveZeroidUrl()` live in `src/config.ts`.

### opencode backend

`src/daemon/providers/opencode/` drives opencode 2.2 over its HTTP API
(user guide: [docs/opencode.md](docs/opencode.md)). What's particular:

- **One private server per daemon** (`OpencodeServer`, server.ts): started by
  the first opencode session's first turn, shared, restarted on next use if it
  died, stopped by the `opencode` shutdown step (a start in flight gives up, its
  key files removed) and by opencode itself when codeoid's stdin pipe closes. Loopback, fresh password per start, run in an empty read-only dir alone in a fresh root, made where no dir up to `/` holds anything of codeoid's at any depth (`opencodeServerCwd`, `leadsToCodeoid`: never the daemon's temp dir, which holds sign-in homes, or a dir holding it at any depth but `/`, nor below a `.git`/`.hg`, nor beside the database; none such: not started), since `/proc/$PPID/cwd/..…` reaches each of them, database
  `providers.opencode.dbPath` (default beside codeoid's `dbPath`), logs, state,
  caches and temp files in `providers.opencode.dataDir` (its XDG dirs and
  `TMPDIR`; default beside `transcriptDir`). The version
  from `GET /api/info` must be 2.2.x from 2.2.5 on (`opencodeVersionProblem`;
  2.2.2 runs a redirection-only shell line unasked); outside it the
  registry takes the backend off with the reason as its hint.
- **Hosted models** (policy.ts `HOSTED_PROVIDER_IDS`): opencode's own
  providers on opencode.ai, `opencode` (Zen, free no-key models 2.2.5 makes
  the default with no credential) and `opencode-go`, are off unless
  `providers.opencode.hostedModels`: the injected config's
  `disabled_providers` names them (a `provider.use` deny), nothing carried
  from the user's config or codeoid's own reaches them (`hostedIdsOf`: a
  hosted id, an entry whose `canonical` copies one, one with a URL on
  opencode.ai, one with a `{file:}` in a setting that builds a URL or host or in a header's name
  (`uncheckedReference`: a URL only opencode resolves; a credential through a file is carried), one whose
  host-building setting isn't plain or any setting naming opencode.ai (`hostSettingProblem`: Bedrock `region`,
  Azure `resourceName`, Vertex `location`, …), and models on those;
  `userModelConfig`), a carried
  `enabled_providers` stays a restriction less those ids, with codeoid's
  own provider ids added, the server's env sets `OPENCODE_DISABLE_FREE_MODELS` and
  `OPENCODE_DISABLE_MODELS_FETCH` (2.2.5 fetches its catalog from
  models.opencode.ai at every start), a server still offering one is refused
  (`hostedProviderProblem`: by id, `canonical`, a config document's opencode.ai URL or spliced host,
  or a listed model's substituted settings, `hostedModelInfo`, which `#offered` applies per turn too), and a turn with no usable model fails before its
  prompt, saying what to set (`#checkModel`).
- **Credentials** (credentials.ts): the server's environment carries none
  (`buildOpencodeEnv`), nor a proxy URL with credentials. codeoid's
  Anthropic/OpenAI/Google keys (each with the gateway its `*_BASE_URL`
  names, as codeoid's own backends send it: `gatewayFor`; a gateway or
  Qwen endpoint URL carrying a credential, query or fragment withholds the
  key), its Qwen backend on its default account or on a key it is set up for (`qwen`, which then
  keeps `OPENAI_API_KEY` from `openai`) and its `oai:` endpoints
  (`oai-<name>`) are written at each start to 0600 files in this daemon's
  own `<namespace>-<pid>-<nonce>` dir of `codeoid-credentials/` (beside the database)
  and named in the injected config with opencode's `{file:}` substitution;
  opencode reads them again for each location it loads. They're removed when
  the server stops, dies or is refused, and a gone daemon's at another's
  start, after its bind (`clearStaleOpencodeCredentials`: a pid is checked
  only within its host, boot and pid namespace, `OPENCODE_PID_NAMESPACE`;
  another namespace's dir goes only once its heartbeat mtime is a day old,
  so a running daemon's dir is never touched); only codeoid's own file names are ever removed,
  never recursively. The gate refuses every daemon's and the database at
  the configured and default locations and every one a server ran with
  (`opencode-locations.jsonl` beside codeoid's database, recorded before
  a key is written), opencode enabled or not (`opencodeSecretLocations`),
  and so the server's config dir beside each (opencode loads a plugin
  written there at once, inside the server) and the `data/`, `state/` and
  `cache/` of the configured and default `dataDir`, less the two dirs
  opencode names to the model (`data/opencode/tool-output` and `…/shell`, a
  truncated tool's and a shell's full output: `registerSecretPaths`'s
  `open`, judged as written; a link in them where it leads); its `tmp/`
  stays the model's (`opencodeRefusedPaths`). The default model is
  handed over only as a `provider/model` id (`OPENCODE_MODEL_ID`).
- **Policy** (policy.ts): opencode asks about every action. Session rules end
  in ask-everything; the server's agents are checked at start and a subagent
  that would act unasked gets overrides (one restart) or the server is refused;
  never-asking tool plugins are disabled; saved "always" rules are deleted.
  Replies are `once` or `reject` with a message, never `always`
  (`OpencodeClient.replyPermission` can't express it). opencode follows a
  `webfetch`'s redirects itself, checking hops only against the rules, so an
  approved fetch's session carries a fence while it runs (`fetchFence`: other
  origins denied) and it is lifted when the call settles. A plugin can settle a
  request itself, so the server's global config dir is codeoid's
  (`OPENCODE_CONFIG_DIR`, `config/` beside the DB; only the provider and model
  keys of the user's `~/.config/opencode` are carried in, less a provider whose
  package opencode doesn't bundle or with an `{env:}`, its relative `{file:}`
  made the user's config dir's, its literal strings handed over from
  `carried-<n>.value` files beside codeoid's keys: `userModelConfig`), a server listing a
  plugin that isn't a built-in is refused at start and before every turn
  (`checkPlugins`), as is one whose config documents above the injected
  config (`/etc/opencode` outranks it) turn formatters back on (the injected
  `formatter: false` resets those below; `formatterProblem` over
  `GET /api/config`: a formatter runs after an edit unasked), and a call that succeeded without asking stops the server
  (its own turn says why; the server's other sessions get a neutral reason;
  a call read back after a feed gap is judged the same, `#settleReadBack`) —
  except a shell line with no command in it (`commandlessShellLine`), which
  opencode 2.2.5 runs unasked by its own rule (a declaration builtin listing
  the shell's state, `export -p`, counts only in the session's own shell:
  a gap child's may still be the server's). Such a line can still expand a
  variable, so every session's and child's shell runs with a bare environment
  (`opencodeShellEnv`, `PUT …/environment` before every turn and as a child is
  learned; a child's requests are allowed only once it's set): the server's
  model keys and injected config never reach it. The server's own `SHELL`,
  which opencode runs every line with (any but fish and nu), is codeoid's
  shim (`writeOpencodeShellShim`, `<dataDir>/bin/codeoid-shell`), which runs
  bash (`opencodeServerShell`: absolute `PATH` entries only, the shell #431
  judges lines as) through the launcher the session's own shell environment
  names (`CODEOID_SANDBOX_LAUNCHER`, set with the bare env: inside its OS
  sandbox, #448), or bash itself for `off`; with neither (the server's own
  environment, a gap child) the line runs nothing.
- **Version control** opencode runs unasked (repo discovery, snapshots,
  `hg log` for a project id) runs none of a repository's code: the server's
  environment gives every git `OPENCODE_GIT_OVERRIDES` through
  `GIT_CONFIG_COUNT` plus `OPENCODE_GIT_ENV` (no transport, no lazy fetch),
  and every hg `OPENCODE_HG_ENV` (`HGRCSKIPREPO`, empty `HGRCPATH`); the hg
  plugin is disabled; the server's `PATH` is only the daemon's absolute
  entries (`absolutePath`: a `.` would run a repo's `./git`). A workdir under a `.hg` is refused when the server's
  hg is older than 5.4 or won't say (`mercurialProblem`, `mercurialCheckout`), and one
  in a git repository when its git is older than 2.31, which ignores
  `GIT_CONFIG_COUNT`, or won't say (`gitProblem`, `gitCheckout`).
  Filter/textconv drivers can't be overridden by name; 2.2.5 applies none
  unasked. A session's shell has its own environment, so none of it.
- **Paths** (translate.ts): every path a call names (cards, the secret-path
  gate's input, a shell's workdir, directory cards) is judged by one rule,
  `realTarget`: resolved as the kernel does in opencode's process, one
  component at a time (`..` physical, a link's target spliced unnormalized),
  both as written and as opencode collapses it. A per-process link
  (`/proc/self`, `/dev/fd`, any procfs link) gets an `unshowable` card; any
  step it can't be sure of (`..` after a missing component, the two readings
  differing, `ENOTDIR`/`EACCES`, a loop) gets `opencode_unresolved_path`,
  which `isUnresolvedPathTool` keeps asked in guarded and interactive mode
  and refused in autonomous mode.
- **Location**: opencode runs a session's tools in its location, and a fork
  keeps its source's. A fork (or a resumed session) whose location isn't the
  workdir is moved there (`#moveInto`, `POST …/move`; the move's own
  execution is waited out before the session is followed) before anything
  runs; one that didn't move falls back to the transcript seed in a new session.
- **Teardown** stops the session's execution, subagents and background shells
  (`GET`/`DELETE /api/shell`: a stopped shell still wakes its session), and the
  wake. An attach it overtakes mounts nothing more and adopts no session
  (`#epoch`); one already mounting is waited out (bounded), so its mounts and
  token go with the rest. A prompt still being posted is waited out (bounded):
  one that lands after the teardown (or after an interrupt) is stopped by
  `#post` (`#stopLanded`), and after a teardown waited until it has stopped,
  so a turn after it never joins it. A fresh attach to a session found running stops that leftover
  execution before prompting (`#stopLeftover`). Running means listed in
  `GET /api/session/active`, for a child as for the session: a server that
  died mid-execution never wrote their `idle`, so a stored `busy` is stale
  on the next server (a gap's read-back neither adopts nor keeps such a child).
- **Events**: the live feed is the only stream: it carries each session's
  durable events (blocks, tools, steps with cost, executions; deduped by
  `durable.seq`) and the ephemeral ones (deltas, `permission.asked`, forms,
  `usage.updated`, child sessions). opencode 2.2's per-session log endpoint
  replays nothing and follows nothing, so it isn't read; after a feed gap
  (`#afterGap`) children created in it are listed (`?parentID=`) and each
  running child is read back (cards, steps, end), then the turn is read back
  from the session's messages (`#reconcile`: ended blocks, steps, settled
  cards, steers delivered — a delivered input is a user message under its
  inbox id; a turn whose execution ended in the gap ends there, unless a
  message pushed behind it waits for the next execution — one stored after
  the last reply isn't answered yet), or with no
  turn open an execution that started unseen is adopted and read back. A
  request re-offered after one takes its call's input from the stored
  message. A session the feed names that the provider doesn't know (a
  subagent continued by its id after a rebuild: opencode reuses it silently)
  is looked up when it starts or asks, and adopted if it's a child, what
  came meanwhile replayed (`#whenChild`); its steps that ended before codeoid attached aren't billed again when it is read back. Settled calls and counted steps are remembered across turns, so a
  late feed repeats nothing. Spend past the steps in `usage.updated` (the
  title opencode generates, a compaction's requests) is billed as a side
  call, and the running total is read as a turn ends (`#finishCounted`: the
  title lands just after the execution; a message pushed during that read
  still joins the turn); a compaction's end isn't counted. A turn ends with its execution
  (after any steer request still in flight, and any read-back) — not one
  opencode started before the turn's prompt went out (a wake while it
  attached, an adopted turn's it superseded), unless its input is delivered
  into that one; a
  `now`/`next` push waits for the turn's prompt to be posted, steers and owes
  Session one absorbed `turn_done` (paid at the steer's
  `session.inbox.delivered`, when its request answers if delivery came first,
  or — refused — just before the turn's last `turn_done`); `later` is
  delivered inside the running execution (one queued after its last step
  runs in the next execution, which the turn waits for, after a failed one
  too; not started in 3s, it is withdrawn as the turn ends, saying so:
  `opencode.queued_message_withdrawn`). A user interrupt or a budget stop
  withdraws the turn's undelivered inputs from opencode's inbox, and so does
  an execution interrupted from outside codeoid (`#dropPushed`: the turn ends
  there, a steer's boundary paid), and a teardown, which keeps the session
  (it also waits, bounded, for a push still being posted: `#send` withdraws
  one that lands after its turn closed); every other end withdraws them too
  (`#closeTurn`). opencode keeps its inbox in its database, across a server's
  death and a daemon restart, so before every prompt (and as a session is
  resumed, before a leftover's stop or a move) every user input left there
  is withdrawn (`#sweepInbox`, fail-closed, after pushes still in flight). An
  interrupted execution whose end the feed doesn't show in 5s is read
  back (`#settleInterrupt`, bounded) before the turn ends, so its cards
  settle and its aborted step is billed to it.
- **Code Mode** (`execute`) and opencode's `browser` tools are hidden by deny
  rules: on 2.2.2 a Code Mode script's `fetch` runs without asking.
- **MCP** mounts are per location in opencode, so each session's are named
  `coid<sha(session)>_<name>` and its rules deny other sessions' (`coid*`).
- **Commands** (`runnableCommand`, policy.ts): only opencode's built-ins
  (known by name and listed description: a config command replaces one of
  the same name) and the prompts of the session's own mounts run as
  commands. Another session's mount prompt would run with its credential;
  a config command's template runs `` !`…` `` through the shell, arguments
  included, unasked. Any other `/name …` goes to the model as text.

### Local models (llama.cpp)

The `llamacpp` backend drives a `llama-server` the user runs themselves, over
its OpenAI-compatible API — `OpenAIProvider` under a distinct id
(`src/daemon/providers/llamacpp/`). Off by default
(`providers.llamacpp.enabled`). User guide: [docs/local-models.md](docs/local-models.md).

What differs from the cloud `openai` backend, and why:

- **Context window** comes from the server's `/props` after every turn
  (per-request `n_ctx`), and the pre-first-turn floor is llama-server's own
  default of 4096 — a cloud-sized table entry would overflow a local server.
- **External MCP servers are opt-in** (`providers.llamacpp.mcpServers`):
  tool definitions ride in every prompt, and a few servers' worth exceeds a
  local context before the user types. Built-in memory tools are always on.
- **Tool schemas are made strict** (`strictJsonSchema`): llama.cpp compiles
  them into a grammar and 500s the whole request on an annotation-only
  subschema such as `{ "description": "any value" }`.

Turn cost (#430): a backend that reports none (Codex, OpenAI-compatible,
Gemini, Qwen) has its tokens priced in `Session.#turnCost` from
`src/daemon/pricing/` — a LiteLLM snapshot (`bun scripts/update-pricing.ts`)
under `pricing.models` overrides. A turn with no price is `unknown`, never $0:
it's counted apart (`SessionUsage.costUnknownTurns`) and stops a capped routine.
opencode's turns carry its own figure (`costSource: "backend"`), `unknown` when
part of the spend went unreported (`Usage.lost`: a step aborted with no usage,
still open when its turn ended or its server went, an attempt that broke off after part of an answer (real 2.2.5 fails it with the response's 200, then retries: only a status ≥400 with nothing streamed is a refusal), a gap read-back that failed,
a compaction ended `compaction.interrupted`: real 2.2.5 announces no start;
an execution interrupted before it announced a step, `#noStepInterrupted`: real 2.2.5 has often sent the step's request (a step whose start fell in a feed gap is known from its blocks, calls or end, or the gap's read-back: `STEP_EVIDENCE`);
not a step whose connection was never made with nothing streamed, `neverConnected`),
and no source for a $0 with tokens (`Usage.unpriced`: Session prices those, as
Claude's); a failed turn's result rides its `error` event (`error.result`), never
carried into the next one.

Config file at `~/.codeoid/config.json` (optional). Env vars take precedence.

Data stored at:
- `~/.codeoid/codeoid.db` — SQLite (sessions, audit log)
- `~/.codeoid/transcripts/` — JSONL transcripts per session
- `~/.codeoid/transcripts/<id>.canonical.jsonl`, `<id>.turns.jsonl` — canonical history + turn index
- `~/.codeoid/transcripts/checkpoints/` — per-session workspace snapshots

Web UI available at `http://localhost:7400/ui/` when daemon is running.
