# Features

> Full feature reference for Codeoid. For install and a quick tour, start with the [README](../README.md).

### Harnesses

A session's *harness* (the agent backend it drives) is chosen when the session is created and can be changed by forking. Codeoid ships six, all behind one `SessionProvider` interface — adding a backend is one factory plus one `register()` call, and nothing else in the daemon changes.

| Harness (`providerId`) | Backed by | Available when |
|---|---|---|
| `claude` (default) | Claude Agent SDK | always |
| `openai` | OpenAI API | `OPENAI_API_KEY` is set |
| `gemini` | Google Gemini API | `GOOGLE_API_KEY` is set |
| `codex` | Codex CLI (app-server) | `codex` resolves on `PATH` (or the bundled binary) |
| `pi` | pi CLI | `pi` resolves on `PATH` (or the bundled binary) |
| `gemini-cli` | Gemini CLI (ACP) | `gemini` resolves on `PATH` |
| `antigravity` | Antigravity CLI (ACP), a Google AI Pro/Ultra subscription | `agy` resolves on `PATH` or in `~/.local/bin` |

Pick a harness when you create a session — the New Session modal in the web UI or TUI shows the choice whenever more than one backend is registered — or **fork across backends**: fork a Claude session onto Codex and it resumes with the parent's full conversation, so one backend can pick up exactly where another left off. A backend that isn't authenticated or installed simply doesn't appear as an option (no cryptic first-turn 401s).

#### How a fork, switch or rewind carries the conversation

Files are the checkpoint's business: a fork in its own worktree starts from the turn's checkpoint, and a rewind can restore files too.
The conversation is handed over in the backend's own form wherever the backend allows it, and as a text transcript only where it doesn't:

| Going to | Same backend (fork, rewind) | From another backend (fork, switch) |
| --- | --- | --- |
| `claude` | Claude forks its own session at that turn: nothing converted or cut, reasoning included | codeoid writes the conversation as a Claude session, real tool calls and results, and checks it with the SDK's own reader before using it |
| `codex` | Codex forks its own thread through that turn | codeoid injects the conversation into a new thread as Codex's own history items |
| `openai`, `gemini`, `llamacpp` | the full history, natively, every turn | the full history, natively, every turn |
| `pi`, `gemini-cli`, `antigravity`, `qwen` | a text transcript in the first prompt | a text transcript in the first prompt |

Reasoning never crosses vendors (Claude's is signed, OpenAI's encrypted).
History codeoid builds that doesn't fit the target's window loses its oldest turns, with a notice; a native fork isn't used when the source was already running near the target's window, nor from a turn that ended in an error, so a fork is the way out of an overflowed session rather than a copy of it.
On a fork or switch the session says which way it went (`↪ … continues its own conversation`, `↪ … was given … as its own history`, or `↪ … carried as a text transcript`), and if a native path fails it falls back to the transcript and says so.
History a `tool_result` [hook](hooks.md) redacted is never forked natively — a fork would copy the backend's unredacted log — so codeoid's redacted record is used instead.
Turns rebuilt from a displayed transcript, such as an imported session, are never built into native history (they aren't the model's own words, so they stay quoted); a native fork from a real turn after them is still used.
Like every Claude session codeoid runs, a session it writes or forks for Claude lives under `projects/` in `CLAUDE_CONFIG_DIR` (default `~/.claude`), and is subject to Claude Code's own `cleanupPeriodDays`.
`session.nativeContinuation: false` (or `CODEOID_NATIVE_CONTINUATION=false`) keeps everything on the transcript.
Native continuation is tried before the `CODEOID_CONTEXT_STRATEGY` seed (`transcript` or `vws`), which still applies to every backend it doesn't cover.

#### A fork leaves the parent's background work with the parent

Background agents and shells the parent started before the fork keep running in the parent and report only there.
The fork works on its own instruction and never waits for them, reports them, or counts them as its own.
Each fork records the moment it began, and its Claude backend is started with `CLAUDE_CODE_RESUME_SOURCE_ALIVE` set to that time, so Claude Code doesn't report background work recorded before it (deliver its result, or tell the model to relaunch it).
Background work the fork starts itself comes after that moment, and Claude Code recovers it after a restart as it would for any session.
The `env` of a project's `.claude/settings.json` or of your own `~/.claude/settings.json` can set or clear that variable; the rest of this section doesn't depend on it.
Claude Code keeps its cloud agents' registrations next to the session, and polls every one it finds there when the session is resumed.
Before a fork's copy of the parent's Claude session is first resumed, codeoid removes any registration of the parent's from the copy, so the fork never polls the parent's cloud agents; the parent's own session is left as it was.
If the copy's directories aren't plain directories of the copy's own (a symlink, say), or can't be read, codeoid doesn't use the copy: it removes it and builds the fork's Claude session from codeoid's history instead.
Task ids the parent knew of are the parent's: if the fork's backend reports one anyway, the fork stops it in its own process (the parent's copy runs on) and doesn't wake on it.
If that stop fails, or the task is still there three updates or 30 seconds after the stop, it stays in the fork's background list as the parent's, being stopped, until it's gone, the fork's scrollback says so once (even across a restart), and Stop still stops it.
A task that had already finished when it was asked to stop counts as stopped.
A cloud agent of the parent's is never stopped from the fork, because stopping one archives the cloud session it runs in, which would end it for the parent too.
It is listed in the fork as the parent's (cloud), not stopped from here, and the fork doesn't wait on it, report it, or stop it on Stop.
No agent of the fork can stop a task of the parent's either.
Claude Code's stop-task tool takes a task id, an agent id or a name, so in a fork it is allowed only for a task or agent the fork's own backend has listed, or a teammate of the fork's own team (`name@team`), and refused for anything else.
An id with spaces around it is refused rather than trimmed, and a stop-task call a codeoid hook rewrites is checked again as rewritten.
When one of the parent's tasks finishes in the fork's backend, Claude Code may hand its result to the fork's model: in the turn that's running, in a turn it starts on its own, or with the next prompt.
Whichever of those comes first carries a one-shot reminder that the result belongs to the original session and isn't to be acted on, continued or relaunched in the fork.
That holds for an agent the fork stopped too, since Claude Code tells the model a stopped agent's partial result; a background shell the fork stopped needs no reminder, because Claude Code says nothing about it.
The reminder goes out exactly once, even when the task finishes, or Claude Code starts a turn, while a prompt of yours is on its way to the backend.
The reminder is saved with the fork until it has gone out, so a restart doesn't lose it, and it is kept in the fork's history, so a later backend or fork sees it too.
The fork's scrollback shows `A background task of the parent session finished; its result stays with the parent.` once for each such task, even across a restart.
Nothing is stopped or refused for it: the fork's own turns and agents carry on as usual.
The result itself stays in Claude Code's own copy of the conversation, which codeoid can't edit; the reminder is what tells the model it isn't the fork's.
Every tool call made in the fork by a parent's agent that wasn't known to have finished is refused, including the ones Claude Code would allow without asking (reads inside the working directory, `permissions.allow` rules, codeoid's memory and fleet tools), so it can't start agents of its own there either.
Teammates are handled on a best-effort basis, and this likely never comes into play: Claude Code doesn't set up teams when codeoid runs it.
Where a teammate does run, one of a team other than the fork's own is taken as the parent's, since Claude Code names a session's team after the session by default.
With `CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME` set in the daemon's environment, every session's team has that name, so a fork refuses every teammate, and says so once in the daemon's log.
A team named in Claude Code's settings (`existingTeamName`) can't be seen by codeoid at all.
A parent's agent that had finished isn't refused, since nothing of it runs in the fork, but it is still stopped if the fork's backend ever runs it.
Claude Code keeps an agent's transcript with the session that ran it, so the fork can't continue it, and can't change the parent's copy.
The refusal is decided before anything else and fails closed: an error while handling it still refuses the call.
It is checked again when Claude Code asks codeoid to approve a call, in case the first check was skipped.
Refusals are audited as `session.foreign_agent_deny`, the first for each agent and then at most one a minute, and the fork's scrollback says once per agent (even across a restart) that an agent of the parent session tried to use a tool and was refused; the agent's activity itself isn't shown.
Two limits remain.
A sandbox network request carries no agent id, so one from a parent's agent asks you like any other.
A teammate that runs as a separate Claude Code process (in a terminal pane) runs its own hooks, which the fork never sees.
When the parent had unfinished background work, the fork's first prompt tells the model, on every backend, that the work belongs to the original session and can't be continued from the fork, and the fork's scrollback shows `Background work the parent was running stays with the parent`.
A fork from an earlier turn counts only the work the parent had launched by that turn, where its history shows when that was.
A fork of a fork is told about its grandparent's work too, unless the history it starts from holds the prompt that carried its parent's own note.
A note an older ancestor gave doesn't count, because it covers only the work launched before that earlier fork.
The note is spent only when a prompt carrying it reaches the backend, and going back to before that prompt brings it back for the next one.
Every session remembers its own background tasks and which ones finished, across a restart, so a fork made later still finds that work in a long history.
All of this is saved with the fork, so it holds across a daemon restart, and a fork of a fork also holds its grandparent's tasks as foreign.
A rewind or backend switch inside a session that isn't a fork is unchanged: that session owns its background work.

Memory, identity, attachments, the multi-frontend clients, and device handoff are all provider-agnostic. A few features lean on Claude Code internals and so apply only to the `claude` harness: backing-session [auto-rotation](#context-reduction-stack), Claude Code slash-command [pass-through](#terminal-client), and `.claude/commands` workspace commands.

### Terminal client

Codeoid has two terminal cockpits, both speaking the daemon's WebSocket protocol:

- **[codeoid-tui](https://github.com/highflame-ai/codeoid-ui) (recommended)** — a native
  Rust/[Ratatui](https://ratatui.rs) client in its own repo. A true cell-matrix
  framebuffer, so it stays jitter-free under high-frequency streaming deltas.
  Build once (`cargo run -p codeoid-tui --release`) and point it at the daemon.
- **Built-in `codeoid tui` (Ink/React)** — ships in this repo as a zero-install
  fallback. Documented below. Same protocol, same daemon; codeoid-tui supersedes it.

`bun src/cli.ts tui` launches the built-in Ink cockpit with everything in one view:

```
[▾ studio2  @  /Workspace/codeoid]

You
  use the Explore agent to survey src/daemon and summarize

Claude
  I'll use the general-purpose agent to explore the structure...

[general-purpose] ✓ Glob **/*.ts
[general-purpose] ✓ Read src/daemon/session.ts
  1  /**
  2   * Session — wraps a single Claude Agent SDK query...
  ...

Claude
  ## Summary
  The daemon module has 14 files. Key layers:
  ...

╭──────────────────────────────────────────────────────────────╮
│ ● test  ▸● studio2 ᴀ⚡ 📌1  ● core                            │
│──────────────────────────────────────────────────────────────│
│ ⠋ Reasoning…  4s  ·  Ctrl-X to interrupt                     │
│ acting as …/agent/codeoid-session-7838ee1d                   │
│   via general-purpose  …/subagent/explorer-abc               │
│──────────────────────────────────────────────────────────────│
│ ● connected · studio2 @ /Workspace/codeoid · working · mode: autonomous (42 actions left) │
│──────────────────────────────────────────────────────────────│
│  Enter to send · Ctrl-N new · Ctrl-G switch · ? help         │
│ › _                                                          │
╰──────────────────────────────────────────────────────────────╯
```

**Keybindings:**

| Key | Action |
|---|---|
| `Ctrl-N` | New session |
| `Ctrl-G` | Switch session (fuzzy) |
| `Ctrl-D` | Destroy focused session |
| `Ctrl-X` | Interrupt focused session |
| `Esc` | Clear input draft — or interrupt if input is empty and session is working |
| `Shift-Tab` / `Ctrl-M` | Cycle execution mode |
| `y` / `n` | Approve / deny pending tool (when input empty) |
| `?` | Show keybindings overlay |
| `Ctrl-C` | Quit the TUI (sessions keep running) |

**Prompt editor:**

| Key | Action |
|---|---|
| `Enter` | Send |
| `Alt-Enter` / `Ctrl-J` / `\↵` | Insert newline |
| `Up` / `Down` | Cycle prompt history |
| `Ctrl-A` / `Ctrl-E` | Line start / end |
| `Ctrl-U` / `Ctrl-K` | Clear to start / end |
| `Ctrl-W` | Delete previous word |
| `@<path>` | Autocomplete a workspace file → attaches to send |
| `/` | Slash-command hint overlay |

**Slash commands** (built-in):

| Command | Action |
|---|---|
| `/clear` | Clear the visible transcript (memory kept) |
| `/new` | New session (opens modal) |
| `/switch` | Switch session (opens picker) |
| `/destroy` | Destroy focused session |
| `/interrupt` | Interrupt focused session |
| `/mode [target] [budget]` | Set execution mode. `/mode autonomous 100` = 100 write actions budget; `/mode autonomous 0` = unbounded |
| `/pin <path>` | Pin a file — prepended to every turn |
| `/unpin <path>` | Unpin a file |
| `/context <path>…` | Attach files to the NEXT turn only |
| `/rotate` | Roll over the Claude Code backing session — fresh context, memory preserved |
| `/who` | Print the identity chain (user → agent → sub-agents) |
| `/help` | Show keybindings |

**Pass-through**: any `/command` that isn't a Codeoid built-in or a workspace command is forwarded verbatim to Claude Code — `/compact`, `/agent`, custom subcommands all work without Codeoid knowing about them.

**Workspace commands**: any `.claude/commands/*.md` in your workspace auto-loads as a slash command on session focus. The file body becomes the prompt template; `$ARGUMENTS` is substituted with whatever the user typed after the command name. Zero Codeoid changes when you add new commands.

### Cross-session memory

Codeoid records every tool call, result, and reasoning block as an **episode** — stored verbatim, never summarized or truncated, retrievable via hybrid search. Every backend gets four tools:

- `recall(query)` — semantic + keyword search across all prior sessions in this workspace. Ask in a sentence: an episode needn't hold every word, and one holding more of them ranks higher. A quoted query, a command, a path or an identifier gets the episodes holding it exactly first. `only_failed`, `backend`, `origin` and `cwd` narrow it: `recall("tests", only_failed: true)` finds what failed last time, with its output.
- `recall_file(path)` — past episodes that touched a file
- `timeline(limit)` — chronological list of recent activity across sessions
- `get_episode(id)` — the full verbatim content of one episode, paged for long ones, or by line ranges: `lines: [[-80, -1]]` returns the end first, where an error is

Each tool call is stored with its exit code (when the backend reports or prints one), the directory it ran in and how long it took, and every episode with the backend, model and whose turn it was (the owner's, another person's, the agent's own background work, a dispatched worker's). The conductor's `fleet_recall` takes the same `only_failed`, `backend` and `origin`.

**Nothing is cut.** A tool result of any size is kept whole, zstd-compressed (a 10 MiB build log stores in about 5 ms at ~5% of its size). What gets full-text indexed and embedded is a bounded view of it — the head, the tail, and the error/warning lines from the middle — so a huge output never stalls the daemon while SQLite indexes it. When [output compression](#context-reduction-stack) shortens a command's output for the agent, memory stores the uncompressed original.

**Semantic recall** embeds each episode in up to 8 windows (`memory.embeddings.maxWindows`), placed on the head, the tail and diagnostic lines, and scores an episode by its best window — so a failure deep in a long log is findable by meaning. Embedding runs on a worker thread, off the daemon's event loop. Turn it off with `memory.embeddings.enabled: false` (`CODEOID_MEMORY_EMBEDDINGS=0`): the model is never downloaded or loaded, and recall runs on full-text search alone.

Memory is **workspace-scoped via `git rev-parse --git-common-dir`**, so all [git worktrees](#parallel-sessions--git-worktrees) of the same repo share one workspace — feature branches inherit the main line's knowledge.

**What's in the store:**

```
~/.codeoid/memory.db            — SQLite (episodes + FTS5 + embeddings)
~/.codeoid/models/              — BGE-small-en-v1.5 (~50MB, downloaded once)
```

**Ranking:**

| Signal | Weight | Purpose |
|---|---|---|
| Vector similarity (BGE-small cosine) | 0.55 | Semantic match |
| FTS5 BM25 | 0.25 | Exact-string / function-name match |
| Recency (48h half-life) | 0.12 | Prefer recent context |
| Path overlap | 0.08 | Files touched in common |
| Reply | 0.10 | What was asked and answered, against the many tool calls made on the way |

Replies also get candidates of their own: the best 24 by keyword and by vector, beside the best 24 of everything. A query that names a tool, a file, a directory or failures asks for tool calls, so it gets neither. Session search doesn't favour replies.

**No external spend** — embeddings run in-process via `@xenova/transformers` (WASM). Configurable to Ollama, OpenAI, Voyage via the `Embedder` interface.

Disable with `CODEOID_MEMORY=0` if you don't want it.

### Parallel sessions + git worktrees

```bash
# Start two parallel features on separate worktrees, both sharing memory
bun src/cli.ts new featA --worktree feat/parser --repo /Workspace/codeoid
bun src/cli.ts new featB --worktree feat/ui     --repo /Workspace/codeoid

# In the TUI: Ctrl-G between them
```

`--worktree <branch>` spawns `<repo>.wt-<branch>` via `git worktree add` and points the session at it. The branch is created if it doesn't exist. Idempotent — re-running with the same args reuses the existing worktree.

Because `workspaceId` anchors on the shared `.git/common-dir`, both sessions live in the same workspace for memory purposes. Session A's `Read auth.ts` is available to Session B's `recall("auth flow")`.

### Execution modes

Each session has a mode. Only codeoid's internal memory-recall tools are ever
pre-approved at the SDK layer — every real tool (`Read`/`Grep`/`Glob`/`Write`/
`Edit`/`Bash`/`Agent`) is gated by the mode below:

| Mode | Behavior |
|---|---|
| `guarded` (default) | `Read` / `Grep` / `Glob` / memory auto-approve; `Write` / `Edit` / `Bash` / `Agent` prompt. ≈ Claude Code's default mode. |
| `interactive` | Every tool call prompts for approval — including reads. |
| `autonomous` | Everything auto-approves (no prompts) until the write/exec budget is spent, then reverts to `guarded`. ≈ Claude Code's bypass mode. |

Cycle with `Shift-Tab` (or `Ctrl-M` on terminals that swallow shift-tab). Set explicitly with `/mode autonomous 100` for a 100-action budget. `/mode autonomous 0` for unbounded (use with caution).

The StatusBar shows the current mode + remaining budget; SessionTabs shows `ᴀ⚡` badge when autonomous.

### Attachments

Three ways to add file context to a turn:

**Inline `@file` mentions** (TUI):

```
› what does @src/daemon/session.ts do?
```

Tab-completes from your workspace, resolves the path, attaches the file's content to the turn. Multiple `@paths` per message work.

**`/context`** (one-shot attachments):

```
/context src/foo.ts src/bar.ts
```

Sends a minimal "review these" prompt with the files attached.

**`/pin`** (persistent across turns):

```
/pin SPEC.md
/pin acceptance-criteria.md
```

Pinned files are re-read and prepended on every turn until you `/unpin`. Pins survive daemon restart (stored in `session_pins` SQLite table). The SessionRail shows `📌N` for pinned count.

**Web UI** adds drag-drop and paste support: drop a file onto the chat area, it's read locally (up to 200 KB) and inlined as an attachment.

**Size limits** (enforced by the daemon):

- 100 KB per file, 500 KB total per turn
- Binary files (null-byte sniff) skipped with an inline error marker
- Missing files surface as `<file error="...">` so Claude sees why a path didn't resolve

### Identity chain

Every session gets a primary SPIFFE/WIMSE URI. Sub-agents (spawned via Claude's Agent tool) get their own attenuated identities. Every `tool_call` SessionMessage is stamped with the identity that made it — parent session OR sub-agent worker.

The TUI surfaces this:

- **WorkingIndicator** shows the acting agent URI + any active sub-agents
- **Tool rows from sub-agents** get a green `[name]` prefix: `[general-purpose] ✓ Read foo.ts`
- **`/who`** prints the full delegation chain:

  ```
  ## Identity chain for studio2

  You — user_xxx
    ↓
  Session agent — spiffe://highflame.ai/personal/dev/agent/codeoid-session-7838ee1d
    ↓
  ### Active sub-agents (1)
  - general-purpose (spiffe://highflame.ai/personal/dev/subagent/explorer-abc)
  ```

**Why this matters:** in audit/compliance terms, every tool call is cryptographically attributable to an exact delegated identity. Revoke the parent in ZeroID → the whole chain dies. Sub-agents get scope-attenuated tokens so they can't escalate.

### Device handoff

Detach on laptop, attach from phone. The scrollback buffer (5000 entries / 20MB) replays what happened while you were away. Same session state, same memory, same pending approvals.

```
laptop$ codeoid attach oracle
> refactor the auth module
[agent working...]
Ctrl+C  # detach — session keeps running

# Later, from your phone via Telegram:
/attach oracle
# → scrollback replays → continue the conversation
```

### Context reduction stack

Three orthogonal layers, each opt-in, each carrying its weight:

**Layer C — workspace memory index** (on by default with memory enabled)

A compact markdown block auto-injected into every turn's system prompt. Contains:
- Fingerprint: `294 episodes across 8 sessions · last activity 8m ago`
- Hot files: top 10 by touch count, each with a `recall_file(path)` nudge
- Topic clusters: k-means (k ≤ 8) over episode embeddings, labeled with dominant directory + content terms (optional LLM re-labeling via Haiku when `ANTHROPIC_API_KEY` is set)
- Recent sessions: one-liner per session with its first user-turn summary
- Recall shortcuts: compact tool reference

Rebuilt on a hybrid trigger: `≥ 5 new episodes` OR `≥ 60s elapsed with ≥ 1 new episode`, debounced to max one regen per 15 s so the prompt cache stays warm. Toggle: `CODEOID_WORKSPACE_INDEX=0` disables, `CODEOID_MEMORY_CLUSTERS=1` enables the cluster section.

**Layer B — CLI output compression** (opt-in: `CODEOID_COMPRESS=1`)

A homegrown RTK-style compressor that routes Bash tool invocations through a daemon-local wrapper before Claude sees them:

- `PreToolUse` hook rewrites `Bash({ command: "git diff HEAD~5" })` → `Bash({ command: "bun …/wrapper.ts --b64 …" })`
- Wrapper runs the real command, captures stdout, applies declarative rules (`git-diff` collapses long unchanged context, `git-status` elides huge untracked-files lists, `test-runner` drops passing-test noise, `ls`/`cat`/`find`/`grep` summarize by extension/dir/file), 60–90% reduction on shell-heavy turns
- Stderr **never** compressed (error fidelity matters)
- Raw output lives in our verbatim memory store — the wrapper spills it to a private file named in the hint line (`raw=<id>`), and the daemon stores it in the episode in place of the compressed text, so `recall` + `get_episode` return the original bytes

Rule format is declarative TypeScript:

```ts
export const myRule: CompressionRule = {
  name: "my-rule",
  description: "…",
  match: (cmd) => /^mything\b/.test(cmd),
  compress: (stdout, ctx) => ({ compressed, originalBytes: ctx.rawBytes, ruleName: "my-rule" }),
};
```

Drop new rules in [src/daemon/compress/rules/](../src/daemon/compress/rules/) — first match wins, generic head+tail truncator is the last-resort fallback.

**Layer D — auto-rotation of the backing session** (opt-in: `CODEOID_AUTO_ROTATE=1`)

When context occupancy creeps toward Claude Code's compaction ceiling, Codeoid rolls the underlying Claude Code session to a fresh backing id while keeping codeoid's public session id stable. The user never notices — same tab, same scrollback, same memory.

Seed strategy **B: task-anchor** (current default):

- Capture the most recent user turn from memory
- Inject a `<rotation_context>` block into the first post-rotation prompt with: workspace, rotation count, last user message verbatim, reminder to call `recall` / `recall_file` / `timeline` for prior detail
- No summarization — full verbatim memory is one tool call away

Thresholds (all configurable):

| Threshold | Default | Behavior |
|---|---|---|
| `warnPct` | 60% | (Reserved for UI nudging — currently unused) |
| `rotatePct` | 80% | Auto-rotate when `enabled: true` + over `minTurnsBeforeRotate` |
| `hardRotatePct` | 90% | Rotate even when `enabled: false` (safety net) |
| `minTurnsBeforeRotate` | 3 | Prevent rotation on fresh sessions where seed would be empty |

Each rotation emits a scrollback info message, bumps the rotation counter (persisted in SQLite), and shows `🔄 N` in the StatusBar. Manual trigger via `/rotate` slash command.

### Mid-turn streaming input (VSCode parity)

Claude Code's interactive CLI is turn-based — you wait for the response before sending the next message. The SDK underneath actually supports `AsyncIterable<SDKUserMessage>` streaming, which codeoid uses for mid-turn responsiveness.

When you hit Enter on an idle session: FIFO push, business as usual. When you hit Enter on a **working** session: codeoid auto-sets `priority: "now"` — the SDK aborts Claude's in-flight response and restarts with the new context included. You pay ~1-2 s for time-to-first-token on the restart; the alternative (`priority: "next"`) gets two separate responses instead of one unified one.

Explicit control is exposed on the protocol — frontends can pass `priority: "now" | "next" | "later"` on any `session.send` message. Default is the smart auto-promotion above.

A live `⎆ N queued` badge on the StatusBar shows queue depth. Turning-point feedback: the moment you queue a mid-turn message, an info row appears immediately so you know it was received, even though Claude's reply takes a second to start flowing.

### Autonomous + stop conditions

Flip a session to autonomous mode and send it off:

```
/mode autonomous 50
› go finish the refactor; commit when tests pass
```

The session auto-approves up to 50 write/exec actions. Reads + greps + memory recall don't count against the budget (they're classified as safe). When the budget runs out, the session reverts to interactive — the next write/bash will prompt you.

Status bar shows live budget: `autonomous (37 actions left)`. You can interrupt anytime with `Ctrl-X`.

### Guards

A *guard* observes the session and may inject model-facing advice.
It never vetoes a tool call, never rewrites arguments, and never appears in the tool list — anything that needs to *stop* a call belongs to the approval flow or the autonomous budget instead.

**Repeat-tool guard** (on by default) is the loop-breaker.
It counts runs of consecutive calls to the same tool with identical arguments, and at `3`, `5`, and `8` in a row it injects an escalating advisory telling the model to re-read the result it already has and either change approach or conclude.

This matters most where nobody is watching.
An unattended `dispatch` worker wedged on `Read(same file)` or `Bash(same failing command)` will otherwise burn its whole tool budget and report failure with no diagnosis; the budget caps the damage, the guard catches the cause while the turn can still recover.

Chains are tracked **per emitting agent**, so two subagents hammering the same tool in parallel are two independent runs rather than one interleaved chain that resets forever and never fires.
Argument comparison is order-insensitive (deep key-sort), so `{a:1, b:2}` and `{b:2, a:1}` are the same call.
Any inbound message — owner, background-task digest, or dispatch task — resets every chain, because the guard only claims "N identical calls with *nothing else happening*".

```jsonc
// ~/.codeoid/config.json
"guard": {
  "repeatTool": {
    "enabled": true,
    "thresholds": [3, 5, 8],       // run lengths that fire; each must be >= 2
    "include": [],                  // patterns to track; empty = all tools
    "exclude": ["TodoWrite", "todo_write"],
    "argumentsPreviewChars": 500    // caps the reminder text, never detection
  }
}
```

Invalid thresholds fail loud at construction rather than silently reverting to defaults — a guard that never fires because of a typo is worse than no guard. If the config is bad the session logs it and starts without the guard; an advisory plugin is never a reason to refuse a session.

#### Model Experience

The advisory arrives as injected context on the model's **next** request, wrapped in a `<repeat_tool_notice>` block and explicitly labelled as daemon-authored so it is never mistaken for owner input. The tool call that triggered it is unaffected — already recorded, already on its way to approval or execution.

Injection uses `later` priority, which merges into the running turn without starting a fresh query, so a reminder costs no extra turn. Backends without mid-turn injection get no reminders rather than a message arriving out of context.

#### KV Cache effect

Append-only. The advisory lands after the reusable request prefix and invalidates no prior cache entry. Cost is the advisory itself: ~60 tokens for the brief form, and up to `argumentsPreviewChars` more for the detailed form.

> The **Model Experience** / **KV Cache effect** headings are a convention borrowed from DeepSeek Harness (see [prior-art-deepseek-harness.md](./prior-art-deepseek-harness.md) §4.9). Any feature that changes what the model sees should state both: what reaches the model, and whether it invalidates the prompt prefix. For a harness, prefix stability *is* cost.

### Routines

Saved agent tasks that run on a cron or interval schedule, when something calls their API, or on demand: `codeoid routine add ci-watch --every 15m --check '…' --prompt '…'`.
A *check* (a shell command) runs first; if it prints nothing, the run ends `silent` with no agent started and nothing spent.
An agent that finds nothing worth reporting replies `[SILENT]` and you hear nothing.
Every run is a normal session you can open, approve, continue or fork from any frontend, bounded by guarded approvals (or, when autonomous, a tool budget), a time limit, per-run and per-day spend ceilings, and an auto-pause after repeated failures.
Each routine can carry its own revocable API token for monitors and deploy scripts, and the `routine_end` hook carries each outcome to Slack or a pager.
Full guide: [routines.md](routines.md).

### MCP servers on every backend

An MCP server you add through Claude Code reaches every backend in the session, not just Claude: your global servers in every session, your local-scope ones (`claude mcp add`) in sessions in that directory, and a project's own (`.mcp.json`, project settings) once approved — in Claude Code, or with the drawer's **Approve** (`codeoid mcp approve`), which binds to that exact entry.
The capabilities drawer says, for each, whether it reaches the other backends and why not; changes apply when you choose **Refresh MCP servers** (`/mcp refresh`, `codeoid mcp refresh`), which restarts the backend and resumes the conversation.
Full rules: [mcp-backends.md](mcp-backends.md).

### When an MCP server is down

A backend connects its MCP servers when its session starts.
A server that fails then (a credential that had expired, a server that wasn't up yet) used to stay unusable for the whole session; now it is redialed:

- **On demand:** the Reconnect button next to a down server in the capabilities drawer, `/mcp reconnect <server>` in the web UI or TUI, or `codeoid mcp reconnect <session> <server>`.
- **By itself:** before each turn, a server the backend reports as failed or needing sign-in is retried, waiting longer after each miss (30 seconds up to 15 minutes), so fixing a credential is enough.

Only a server the backend itself reported as down can be redialed, and one redial of a server runs at a time: asking while one is in flight joins it.
The drawer lists every server the backend runs, including ones no config file here declares (claude.ai connectors, plugins' servers, codeoid's own), marked `live`.

When a server comes back, however it came back, the session says so, and the next prompt tells the model too: it was told at start that the server had failed, and would otherwise believe that over trying.
The note goes to that backend only: the session's own history keeps the prompt as typed, so a fork or a backend switch isn't handed a stale report.
Redialing can't run a sign-in: a server that needs one says so, and where it can be done (see below).
This covers Claude sessions, which mount their own servers, codeoid's registry servers included; only codeoid's built-in servers and its OAuth registry servers are dialed by the daemon.

### Signing in to an MCP server from codeoid

A remote MCP server that signs in with OAuth (Slack or GitHub through a gateway, Notion, most SaaS servers) can live in Claude's own config or in codeoid's registry.
In Claude's config the Claude CLI owns the sign-in, and it can only run it in an interactive terminal: a codeoid session drives Claude without one, so the server just reports that it needs authentication.
In codeoid's registry (`"oauth": true`) codeoid signs in itself, from any frontend, phone included, and holds and refreshes the token.

**Adopting** moves a server from the first to the second: the same URL, in codeoid's registry, signed in by codeoid.

- **Web:** "Sign in with codeoid" next to a server that needs a sign-in, in the capabilities drawer, adopts it after a confirmation and starts the sign-in. A project's server whose URL has parts hidden in the drawer (an id or key in its path, a query) isn't offered there: the drawer says to adopt it from the CLI with its full URL, copied from the file.
- **CLI:** `codeoid mcp adopt <server> [--session <s>] [--url <url>]`, then `codeoid mcp signin <server>`. `--session` also looks in that session's workdir (a `.mcp.json`, project servers); `--url` says which server is meant when two share the name, and is required for a project's own server — in full, copied from the file, when the drawer hides parts of it. The sign-in prints an address to open, and finishes from the address the browser lands on, pasted back (or `--callback-url`).

A server that needs a sign-in points at adopting it (for someone who may adopt), with the command that finds it, in its reconnect answer.
Once adopted and signed in, Claude sessions use codeoid's copy from their next turn (until then, the CLI's copy is only denied): it is mounted in-process in front of codeoid's own MCP client, so the token never reaches the agent, and the CLI is told not to connect its own copy (by URL), so the server isn't connected twice.
Signing in or out later applies to a running session from its next turn: its backend restarts and resumes the same conversation (background work running in the old backend process ends with it).
A token the server refuses to renew is forgotten, so the server reads as signed out and offers a new sign-in; a renewal that merely fails (the server unreachable) keeps it.
codeoid never reads or writes the Claude CLI's credentials.

What can be adopted, and why:

- **Remote streamable-HTTP servers** at an ASCII `https` URL (plain `http` only on this machine; an international domain in its `xn--` form), with no credentials or wildcard in the URL, and no headers in Claude's config (they're often its authorization, and adopting would drop them): codeoid holds the token.
- **A plain name** (letters, digits, `-`, `_`; no `__`, not starting with `-`), never one of codeoid's own servers in any spelling.
- **A project's own server** (from a repo's `.mcp.json` or `.claude/` settings) only with its URL named: the repo chose that address, and a codeoid session's Claude connects it without asking, so naming it is the consent. The drawer names it in its confirmation. Where the drawer shows the URL with parts hidden, only the full URL is consent: `https://host/…/mcp` doesn't say which tenant or query the repo put behind the `…`.
- **Never over another server:** not over a codeoid entry of the same name at another URL, nor one whose tools would get the same names; and a project's server never stands in for your own server of that name (or a look-alike) at another address, in any workdir — where your own config has one, codeoid's copy isn't mounted there.
- **Every entry at that address adoptable:** adopting denies the CLI's copy at that URL whatever it's called, so an entry there that can't be adopted (authorized by headers, say) blocks it.

Adopting is daemon-wide and lasting: the server is in codeoid's registry for every session, as any registry server is. It needs `settings:write`, a token's own (not a delegated one), and every attempt is audited with the file the URL came from.
A claude.ai connector is signed in from claude.ai's connector settings instead.
OAuth servers reach every backend: the daemon-run ones through codeoid's own MCP client, Claude through an in-process server in front of it, and Codex, the Gemini CLI and Qwen through a loopback relay on the daemon with a per-session token (#396).
The server's token stays in the daemon either way; a backend never holds it.

### Driven by other agents (MCP)

Claude Code, Cursor, or a CI job can drive codeoid over MCP at `/mcp/control`: list sessions, read their transcripts and usage, and (when allowed) create and prompt them, then wait for the reply.
Every call goes through the same token check, scope check, and tenancy check as a WebSocket client, and is audited under the caller's identity.
There is no approve tool, so what the session's agent then does still needs its owner's approval.
`codeoid mcp config` prints a ready entry for `.mcp.json`. Off by default — see [mcp-control.md](mcp-control.md).

### Web UI

Mobile-first SolidJS SPA at `http://localhost:7400/ui/`. Also works as a Telegram Mini App:

- Session switcher
- Approval buttons
- File browser + drag-drop attachments
- Image viewer: PNG, JPEG, GIF, WebP and SVG files open as images with zoom; screenshots tools return show on their cards ([images.md](images.md))
- Markdown rendering for assistant replies
- Real-time thinking display

### Telegram

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS` (put them in
[`~/.codeoid/.env`](CONFIGURATION.md#codeoidenv--env-only-secrets) so they survive restarts),
then `bun src/cli.ts start`. Commands:

| Command | Action |
|---|---|
| `/auth <api_key>` | Authenticate with ZeroID |
| `/ls` | List sessions |
| `/new <name> <workdir>` | Create session |
| `/attach <name>` | Start receiving output |
| `/detach` | Stop receiving (session keeps running) |
| `/interrupt` | Interrupt running agent |
| `/destroy <name>` | Destroy session |
| `yes` / `no` | Approve / deny tool calls |
| _(any text)_ | Send to attached session |

While a turn is running, a one-tap **⏹ Stop** button appears on the chat —
the mobile equivalent of `Esc` / `/interrupt`.

Thinking content and sub-agent tool calls surface as separate italic messages. Streamed assistant text is buffered per message and flushed when Claude finishes (Telegram's rate limits make per-token streaming infeasible).

### Production resilience

| Pattern | What it does |
|---|---|
| **Retry with fallback model** | Exponential backoff with jitter, 429/529/5xx categorization, falls back to cheaper model after 3 capacity failures. |
| **Graceful shutdown** | LIFO cleanup registry with 30s grace. SIGTERM / SIGINT / SIGHUP handlers drain sessions before closing the store: no new turn starts once the drain begins, and every turn still ending (interrupted by the drain, or stopped just before it) has its late result (its last reply, its cost), what its end starts (the sandbox's git and settings-commit check, the end snapshot, `after_turn` hooks; at most 5 s), a routine run's final row with its spend, and its transcript writes recorded first. A backend that never ends its turn holds the shutdown only its settle bound (2 s; opencode 3 s), every session at once, and is named in the log. |
| **Session resume** | JSONL transcripts per session; user prompts written BEFORE API calls. On daemon restart, sessions rebuild from transcript; `#hasQueried` flag ensures Claude Code's own session store is reused via `resume` instead of re-creating. |
| **Session limits** | **None by default** — running many sessions in parallel is the point. `rateLimit.maxSessionsPerUser` / `rateLimit.maxCreationsPerHour` default to `0` (unlimited); set either for a shared multi-user daemon. Automated spawning is bounded at its source by `dispatch.maxConcurrentWorkers`. |
| **Tool approval correlation** | Each approval request has a unique `approvalId`; first response wins; multiple concurrent approvals supported. |
| **Saved approval rules** | Answer a guarded-mode card once for this session or this repository (`Bash(npm test:*)`, an MCP tool, a fetch host). Every command in a line must be covered, and nothing rated high, not understood or touching credentials runs on a rule. Deny rules refuse in every mode. Listed in Settings → Approvals and `codeoid approvals`; see [approvals.md](approvals.md#saved-rules). |
| **Subprocess stderr capture** | Claude Code subprocess stderr is piped into the daemon log so SDK-level failures are debuggable. |
| **Keep-warm interrupt** | Interrupt (Esc / `⏹` / `Ctrl-X`) stops the in-flight turn via the SDK's `Query.interrupt()` — it reaps the running tool but keeps the backing session alive, so your next message continues on the same context. No re-`query()`, no resume handshake. Claude Code parity. |
| **Never-lose user messages** | A sent message is persisted to the transcript the instant it's accepted — before attachment resolution, rotation, or the SDK call. A failure afterward surfaces a visible `⚠️` row (never a silent drop), and frontends render send rejections instead of swallowing them. |
