# Codeoid

[![npm version](https://img.shields.io/npm/v/@highflame/codeoid?logo=npm&label=npm&color=cb3837)](https://www.npmjs.com/package/@highflame/codeoid)
[![npm downloads](https://img.shields.io/npm/dm/@highflame/codeoid?logo=npm&label=downloads&color=cb3837)](https://www.npmjs.com/package/@highflame/codeoid)
[![CI](https://github.com/highflame-ai/codeoid/actions/workflows/ci.yml/badge.svg)](https://github.com/highflame-ai/codeoid/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/highflame-ai/codeoid/branch/main/graph/badge.svg)](https://codecov.io/gh/highflame-ai/codeoid)
[![published with provenance](https://img.shields.io/badge/published%20with-provenance-2da44e?logo=npm)](https://www.npmjs.com/package/@highflame/codeoid)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-000000.svg?logo=bun)](https://bun.sh)

**Multi-agent harness for AI coding agents — multi-session, multi-frontend, with cross-session memory.**

Run N parallel coding-agent sessions across repos — Claude Code by default, with Codex, Gemini, OpenAI, and pi as drop-in backends.
Switch between them from a terminal cockpit, a web UI, or Telegram.
Memory persists across sessions, so each agent inherits what the last one learned.
Every action is auditable, and with [ZeroID](https://github.com/highflame-ai/zeroid) every agent and sub-agent carries a cryptographic identity.

```bash
bun install -g @highflame/codeoid
codeoid start --local          # no account, no login, no config — running in seconds
```

That's the whole first run. [Add real identities](#path-b--zeroid-identities-for-real-work) whenever you're ready.

> **Terminal client lives in its own repo.**
> The recommended cockpit is [**codeoid-tui**](https://github.com/highflame-ai/codeoid-ui) — a native Rust/[Ratatui](https://ratatui.rs) client that speaks the daemon's WebSocket protocol.
> A built-in `codeoid tui` (Ink/React) ships in this repo as a zero-install fallback.
> See [Terminal client](docs/FEATURES.md#terminal-client).

<p align="center">
  <img src="docs/screenshots/tui.webp" width="860"
       alt="codeoid-ui, the Rust/Ratatui terminal cockpit: a top tab bar of 12 running sessions with the active one boxed, a live session log in the center, a usage and cost readout on the right, a prompt box, and a keybinding bar along the bottom.">
</p>
<p align="center">
  <sub><b>codeoid-tui</b>, the native Rust cockpit, tracking 12 parallel sessions at once. The same sessions open in a <a href="#interfaces">browser and on Telegram</a> — one daemon, one source of truth.</sub>
</p>

## Contents

- [Quick start](#quick-start)
- [Why Codeoid](#why-codeoid)
- [How Codeoid compares](#how-codeoid-compares)
- [Backends](#backends)
- [Architecture](#architecture)
- [Features](#features)
- [Configuration](#configuration)
- [CLI reference](#cli-reference)
- [Development](#development)
- [Contributing & security](#contributing--security)

## Quick start

### 1. Prerequisites

- [Bun](https://bun.sh) v1.0+
- **An agent backend.** Claude is the default: either `claude login` (uses your Claude/Anthropic plan) or `ANTHROPIC_API_KEY` in the environment. Every other backend is optional — see [Backends](#backends).

That's it for the local path. No account, no identity provider, nothing to sign up for.

### 2. Install

Pick **one** path.
This guide writes every command as `codeoid <cmd>` (the global install); **from a source checkout, run `bun src/cli.ts <cmd>` instead** — they're interchangeable.
Don't mix the two.

**A. From npm — recommended, to just use it.**
Codeoid runs on Bun, so install it with Bun (`npm` also works, as long as Bun is on your `PATH` — it's the runtime):

```bash
bun install -g @highflame/codeoid   # or: npm install -g @highflame/codeoid
codeoid --help                      # confirm it's on your PATH
```

If `codeoid` isn't found afterward, your global-bin directory isn't on `PATH` — add Bun's (`~/.bun/bin`) to it, or use path **B**.

> **Renamed.** codeoid used to publish as the unscoped `codeoid` package. It now
> ships from the Highflame org as **`@highflame/codeoid`**; the old package is
> frozen at `0.3.4` and gets no further releases. The command is still `codeoid`.
> npm cannot move a package between scopes, so this is a new package rather than
> a transfer — `bun update` will not carry you across, and neither will anything
> still depending on the old name.

**B. From source — to hack on it.**
Clone, then **run `bun install` before anything else**:

```bash
git clone https://github.com/highflame-ai/codeoid.git
cd codeoid
bun install                   # REQUIRED first — pulls commander and the rest
```

> ⚠️ Skipping `bun install` and running `bun src/cli.ts …` straight from a fresh clone fails with `error: ENOENT while resolving package 'commander'`.
> Run `bun install` once in the checkout and it's fixed.

### 3. Choose an auth posture

Codeoid has exactly two, and you pick at startup. Start with **local**; graduate when you need identity.

| | **Local** — `codeoid start --local` | **ZeroID** — `codeoid start` |
|---|---|---|
| Setup | none | `codeoid login` with a key |
| Best for | trying it, solo work on your own machine, demos | real work, teams, anything audited or shared |
| Identity per agent + sub-agent | ❌ self-asserted operator | ✅ cryptographic (SPIFFE/WIMSE) |
| Delegation, scope attenuation, revocation | ❌ | ✅ |
| Audit attribution | records every action; principal self-asserted | cryptographically attributable |
| Reachable from other machines | loopback only | ✅ |
| Telegram frontend | ❌ | ✅ |
| Memory, every backend, fork, conductor, telemetry, TUI + web | ✅ | ✅ |

Everything that isn't about *identity* works identically in both.
Scope enforcement is the same code path in both — local mode changes the issuer, not the mechanism.

### Path A — Local: no account, no login

```bash
codeoid start --local
```

The daemon mints a one-off token, prints it, publishes it to `~/.codeoid/local-token-<port>` (mode `0600`), and binds `127.0.0.1` only.
Then, from another terminal:

```bash
codeoid tui                                  # the cockpit — token picked up automatically
```

or drive it one command at a time:

```bash
codeoid new demo .                           # a session in the current directory
codeoid send demo "what does this repo do?"
codeoid ls
```

or open **<http://localhost:7400/ui/>** — already signed in, because the daemon hands the page its token.

**What `--local` is and isn't.** It is not "auth off": the daemon runs agents with shell and file-write access, so a token-less port would be an RCE surface for any local process. The minted token, the `0600` file, and the loopback bind are the [Jupyter model](docs/local-mode.md#the-trust-model) — and none of them cost you a setup step. A non-loopback `--host` is refused unless you explicitly pass `--local-allow-remote`.

**Two things to know before you invest work in it:**

1. **No verified identity.** No per-agent ZeroID identity, no delegated sub-agent tokens, no scope attenuation, no revocation, and audit attribution is self-asserted (`anonymous:operator`). Every surface says so — a startup banner, a `local mode` badge in the web UI, and a warning in the identity drawer.
2. **Local sessions live in a reserved `local/local` tenant**, so they won't be listed after a later `codeoid login`. That's correct isolation, but it reads like data loss if you aren't expecting it.

→ **[Full local-mode reference](docs/local-mode.md)** — trust model, the tenant boundary, how clients find the token, and the design invariant.

### Path B — ZeroID: identities for real work

You need a ZeroID key. Two ways to get one.

**Option 1 — Highflame SaaS (recommended, no infra)**

1. Sign up at [highflame.ai](https://highflame.ai) and open Studio → **Code Agents**.
2. Create a code agent and mint its key — you'll get a `zid_sk_...`, shown once, so copy it now.
   - The agent's **credential policy must allow the `api-key` grant type**, or the key won't verify. If minting or registration fails with a grant-type error, switch the agent to a policy that permits `api-key` grants.
3. Log in — Codeoid ships pointing at the Highflame SaaS issuer, so there's nothing else to configure:

   ```bash
   codeoid login                 # prompts for the key (hidden), verifies it, saves to ~/.codeoid/config.json
   ```

**Option 2 — Self-hosted ZeroID (local, ~2 min)**

[ZeroID](https://github.com/highflame-ai/zeroid) is open source.
Bring it up with Docker, mint a key, then point Codeoid at it.

First, in a directory **outside** your Codeoid checkout, run ZeroID:

```bash
git clone https://github.com/highflame-ai/zeroid
cd zeroid
make setup-keys              # generate the ECDSA/RSA signing keys
docker compose up -d         # starts Postgres + ZeroID on :8899
curl http://localhost:8899/health     # → {"status":"healthy",...}
# Then register an agent to mint a key (zid_sk_…, shown once) — use the
# ZeroID SDK / API from its quickstart, e.g.
#   client.agents.register(name="codeoid", created_by="you@example.com")
```

Then, back in Codeoid, log in against your local issuer with that key:

```bash
codeoid login --zeroid local                       # localhost:8899
# ...or any deployment:
codeoid login --zeroid https://zeroid.mycorp.com
```

`--zeroid` accepts a preset (`highflame`, `highflame-dev`, `local`) or any URL.
The issuer is pinned to whatever you log in against — a token minted by any other issuer is rejected.
`login` exchanges the key on the spot and prints the subject + granted scopes so you know it works before the daemon ever starts.

> The daemon fetches the issuer's JWKS to verify tokens, so wherever ZeroID runs must be reachable from the daemon.

**Then start it:**

```bash
codeoid start                 # no --local
```

> **Each client authenticates itself — not just the daemon.**
> `codeoid login` authorizes the *daemon* (saved to `~/.codeoid/config.json`).
> A browser or Telegram client is a separate client under the same zero-trust model, so the web UI's first-run splash asks for a credential too — paste the same `zid_sk_...` key (or a scoped [share token](docs/CONFIGURATION.md)) once; the browser remembers it and exchanges it for a short-lived JWT to talk to the daemon.
> Logging in on the CLI does **not** carry over to the browser.
> (In local mode this step disappears: the daemon hands the browser its token directly.)

### 4. Connect a client

Any of these, against either posture:

```bash
# Recommended: the native Rust cockpit (separate repo).
#   git clone https://github.com/highflame-ai/codeoid-ui && cd codeoid-ui
#   cargo run -p codeoid-tui --release
#
# Or the built-in fallback TUI (Ink/React, no extra install):
codeoid tui
```

Or browse to <http://localhost:7400/ui/> for the web UI.
Telegram is available on the ZeroID path — set `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER_IDS` in `~/.codeoid/.env`.

### 5. First things worth trying

```bash
codeoid new feat-a . --worktree feat-a     # a session in its own git worktree
codeoid new feat-b . --worktree feat-b     # a second one, in parallel — same workspace memory
```

Then, in a session: ask it something, and in the *next* session ask `what did we learn about X yesterday?` — recall returns the real bytes, not a summary.
`/who` prints the identity chain (rich on the ZeroID path, honest about being self-asserted on the local one).

## Why Codeoid

You're orchestrating AI coding agents. Codeoid solves the things Claude Code's single-terminal experience can't:

- **Parallel sessions, shared workspace memory** — Two sessions on two git worktrees building feature A and feature B. Both inherit the same workspace's history. Session B can `recall()` what Session A learned yesterday, no re-read.
- **Never-lose-detail memory** — Every tool call, result, and reasoning block persists as a retrievable episode. No lossy compaction. Recall returns the real bytes.
- **Three-layer context reduction** — Pre-entry compression of CLI output + auto-rotation of the backing context + verbatim recall. Turns that would have cost $0.30 drop to pennies; peak occupancy stays below compaction.
- **Mid-turn streaming input (VSCode parity)** — Send a follow-up message while Claude is already responding. Priority semantics (`now` / `next` / `later`) let you interrupt-and-re-integrate or gracefully queue for the next turn.
- **Production-grade token instrumentation** — Per-turn input/output/cache/cost persisted to SQLite. Live StatusBar shows cumulative + Δ this-turn + cache hit rate + current context occupancy + queue depth + rotation count.
- **Autonomous runs with a budget** — Flip a session to autonomous mode; it auto-approves safe operations until a write/exec budget is spent, then hands control back.
- **Routines that cost nothing when there's nothing to do** — Schedule an agent (`codeoid routine add … --every 15m`) behind a cheap shell check: no output, no model call. Runs are real sessions with guarded approvals, spend ceilings, and a failure auto-pause. [Guide →](docs/routines.md)
- **Device handoff** — Start a session on your laptop, attach from your phone. Scrollback replays. Same conversation.
- **Identity-grade audit** — Every tool call stamped with the SPIFFE URI of the agent that made it. Sub-agents get their own attenuated identities. Delegation chain traceable top to bottom.
- **Multi-frontend** — same session accessible from terminal TUI, browser, or Telegram bot. Share read-only tokens with a teammate.

## How Codeoid compares

Codeoid isn't a general-purpose IDE assistant.
It's built for **long-horizon, multi-session agent work**, where context continuity and token economics matter more than inline code actions — so it optimizes for what the tools you already use don't: verbatim cross-session memory, parallel sessions on one control plane, a cryptographic identity per agent and sub-agent, and per-turn token economics.

Its closest peer is **[Omnigent](https://github.com/omnigent-ai/omnigent)**, another multi-harness meta-harness — both run Claude, Codex, Gemini, OpenAI, and pi.
They optimize for different things.
Omnigent leans on **breadth and isolation**: the widest harness set (incl. Cursor, OpenCode, Hermes), an OS-level sandbox, and credential brokering.
Codeoid leans on **memory and identity**: workspace-scoped verbatim recall, a cryptographic identity per agent and sub-agent (ZeroID), and per-turn token economics — reachable from a terminal, a browser, or your phone.
Rule of thumb: reach for Omnigent when you need OS-level isolation and the broadest harness set; reach for Codeoid when you want persistent cross-session memory and per-agent audit for long-horizon work.

📊 **[Full capability matrix →](docs/COMPARISON.md)** — feature by feature against Claude Code CLI, the VSCode extension, Cursor, Aider, and Omnigent.

## Backends

**Claude is the default and always available.** Every other backend is opt-in and auto-detected:

- **CLI backends** (`codex`, `gemini-cli`, `antigravity`, `pi`) run their own agent CLI. **Codex** and **pi** authenticate with their own login (your existing Codex / pi subscription); **`antigravity`** with a Google AI Pro/Ultra subscription through Google's Antigravity CLI; **`gemini-cli`** uses a Gemini API key or Vertex. `gemini-cli` and `pi` ship **bundled** with Codeoid (no separate install); `codex` and `antigravity` you install yourself.
- **In-daemon API backends** (`openai`, `gemini`) register only when their **API key** is set in `~/.codeoid/.env`. These bill against the key, not a subscription.

Pick a backend per session with `codeoid new <name> --provider <id>`, or switch a live session with `/provider <id>`.
To make another backend the default for new sessions, set `session.defaultProvider` in `config.json` (or `CODEOID_DEFAULT_PROVIDER`), e.g. `{"session": {"defaultProvider": "pi"}}`.
The daemon refuses to start if that backend is misspelled, disabled, or not installed, rather than silently falling back to Claude.
Existing sessions keep the backend they were created on, and the conductor stays on `conductor.provider`.
Set keys from the Settings screen (⚙ / `/settings`) or by editing `~/.codeoid/.env` — see [Configuration](docs/CONFIGURATION.md) for every variable.

### OpenAI-compatible endpoints

Add several local servers or hosted gateways; each becomes a backend named `oai:<name>` without restarting the daemon:

```bash
codeoid endpoint templates                                   # OpenAI, OpenRouter, Groq, Together, DeepSeek, Fireworks, Mistral, Ollama, LM Studio, llama.cpp, vLLM
codeoid endpoint add openrouter --template openrouter --key
codeoid endpoint add gpu-box --template vllm --base-url http://gpu-box:8000/v1 --model qwen3-coder:128k
codeoid endpoint add gateway --base-url https://gateway.example.com/v1 --key
codeoid endpoint test gpu-box
codeoid new local-work . --provider oai:gpu-box
```

`--key` prompts for the credential without echo. Keys and custom header values are stored in `~/.codeoid/endpoints.json` with mode 0600; list responses expose only whether a key exists and the header names. Public URLs require HTTPS. Use `--flavor llamacpp` for llama-server's context-window discovery and strict tool schemas. Pickers offer every chat model the server's `/models` lists, read live and kept for when it can't be reached (`~/.codeoid/endpoint-models.json`). `--model id:context:maxTokens` names a model to offer first, with its settings, and is the default when none is set; one the server doesn't list is still offered, marked, and `codeoid endpoint test <name>` names it. `codeoid endpoint import-pi --file <path>` imports compatible `openai-completions` providers from pi's `models.json`; command-based secrets are not executed.

Manage them in the web Settings → Model servers tab ("Start from" a template) or with `codeoid endpoint ls|set|rm|test|templates`. That tab, and `codeoid endpoint ls`, also list the two built-in servers of the same kind — `openai` (OpenAI's own API, `OPENAI_API_KEY` or an OpenAI account) and `llamacpp` (`providers.llamacpp`) — set up there; their backend ids are unchanged. Edits apply on the next turn. Sessions on a removed endpoint report an error until you choose another backend.

In `codeoid tui`, `/provider` opens the live backend picker and `/model` fetches the selected backend's model catalog.
You can also enter `/provider oai:gpu-box` or `/model <id>` directly.
`/new` (Ctrl-N) includes provider and account choices: Tab changes fields, arrow keys change a choice, and Enter creates the session.
The account field lists the accounts of the provider you selected, and appears only for a backend that takes accounts.

> **A consumer Google (AI Pro/Ultra) subscription runs on the `antigravity` backend** (Google's Antigravity CLI, below).
> The two Gemini backends authenticate with `GEMINI_API_KEY` / `GOOGLE_API_KEY` (from [AI Studio](https://aistudio.google.com/apikey)) or Vertex.
> The difference between those is capability: `gemini-cli` runs the full Gemini CLI over ACP (streaming + its own tools/MCP), while `gemini` is a lightweight in-daemon API client.

<details>
<summary><b>Claude</b> — default, always on (Anthropic)</summary>

Nothing to install — it runs in-process via the Claude Agent SDK. Just authenticate one of two ways:

- **Subscription:** `claude login` (uses your Claude/Anthropic plan), or
- **API key:** put `ANTHROPIC_API_KEY=sk-ant-…` in `~/.codeoid/.env`.
- **Amazon Bedrock:** set `CLAUDE_CODE_USE_BEDROCK=1`. AWS credentials aren't forwarded to the backend by default — allow them through with `CODEOID_AGENT_ENV_ALLOW=AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY,AWS_SESSION_TOKEN`.

Models: the aliases `opus` / `sonnet` / `haiku`, or any full `claude-*` id (`codeoid new work --provider claude`, then `/model opus`).
</details>

<details>
<summary><b>Gemini CLI</b> (<code>gemini-cli</code>) — the richer Gemini backend (API key / Vertex)</summary>

Runs the full Gemini CLI over ACP — streaming plus its own tools/MCP — so it's a fuller Gemini experience than the lightweight in-daemon `gemini` backend.

- **Auth:** set `GEMINI_API_KEY` (from [AI Studio](https://aistudio.google.com/apikey)) in `~/.codeoid/.env`, or configure Vertex (`GOOGLE_*` + a GCP project). A consumer Google subscription is not supported.
- **No install needed** — Codeoid **bundles the Gemini CLI**; at runtime it uses `gemini` from your `PATH` if present, otherwise its bundled copy.

Override the binary with `providers.geminiCli.command`, or disable it with `providers.geminiCli.enabled: false` in `config.json`. Driven over ACP (`gemini --acp`).
</details>

<details>
<summary><b>Antigravity</b> (<code>antigravity</code>) — a Google AI Pro/Ultra subscription, through Google's Antigravity CLI</summary>

Runs Google's own Antigravity CLI (`agy`) over ACP (`agy acp`): your subscription's models — Gemini 4, and the Claude models Antigravity offers — with agy's own agent and tools.
Its commands and file edits are asked about through Codeoid's approvals; agy reads workspace files and searches the web (on Google's side) without asking, like the Gemini CLI.

1. Install the **Antigravity CLI** with Google's installer ([antigravity.google/download](https://antigravity.google/download)); it puts `agy` in `~/.local/bin`, which Codeoid looks in even when that isn't on the daemon's `PATH`.
2. **Unsandboxed sessions** use agy's own login — run `agy` once and sign in. Codeoid refuses to start one while your `~/.gemini/antigravity-cli/settings.json` sets `toolPermission` to `always-proceed` or `proceed-in-sandbox`, under which agy would run tools without asking.
3. **Sandboxed sessions** run on a private copy of agy's token file: a named account's — `codeoid account login work --backend antigravity` (or Settings → Accounts) — or, on a machine whose agy login is that file rather than the desktop keyring, your own. A keyring login can't be used there: the sandbox hides the keyring. Signing in needs Linux with bubblewrap — Codeoid runs the sign-in with the keyring hidden, so it can never replace your own login. A sandboxed session's agy settings are held to asking.

A workspace whose `.agents/` (or `.agent/`, `_agents/`, `_agent/`, up to the repository's root) holds hooks, MCP servers or plugins is refused: agy runs those itself, before Codeoid could ask.
Models are listed once a session starts. Pick one with `/model gemini-4-hydrogen` (or a full id such as `claude-opus-5-5-high`); the thinking effort picks agy's variant of it (low…xhigh) from the next turn.
Google's [Antigravity terms](https://antigravity.google/terms) allow running the unmodified CLI from another harness through its supported interfaces (ACP is one); Codeoid only starts Google's binary, and never uses its login to make requests itself.
Override the binary with `providers.antigravity.command`, disable with `providers.antigravity.enabled: false`.
</details>

<details>
<summary><b>Codex</b> (<code>codex</code>) — OpenAI Codex CLI</summary>

1. Install the **OpenAI Codex CLI** (`npm i -g @openai/codex`) — unlike gemini-cli/pi it is **not** bundled, so `codex` must be on your `PATH` (or point `providers.codex.command` at it).
2. Authenticate with `codex login` (stored in `~/.codex/auth.json`) — uses your OpenAI/Codex plan — or provide `OPENAI_API_KEY` in the environment.
3. Codeoid auto-detects `codex` (your `PATH` plus common Node bin dirs) and drives it over `codex app-server`.

Override with `providers.codex.command`, disable with `providers.codex.enabled: false`. Codex's native approval/sandbox default is derived from the session **mode**; pin it with `CODEX_APPROVAL_POLICY` (`untrusted` / `on-request` / `never`) and `CODEX_SANDBOX_POLICY` (`read-only` / `workspace-write` / `danger-full-access`).
</details>

<details>
<summary><b>pi</b> (<code>pi</code>) — the pi coding agent</summary>

1. **Log in once** with the pi CLI so it stores credentials in `~/.pi/agent/auth.json`.
2. That's it — Codeoid **bundles pi**, so at runtime it uses `pi` from your `PATH` if present, otherwise its bundled copy, driven over `pi --mode rpc`.

Override with `providers.pi.command`, disable with `providers.pi.enabled: false`. `PI_CONFIG_DIR` relocates pi's config/credential directory.
</details>

<details>
<summary><b>OpenAI</b> (<code>openai</code>) — API key</summary>

An in-daemon backend that talks to the OpenAI API. Set `OPENAI_API_KEY=sk-…` in `~/.codeoid/.env` (or via the Settings screen). The backend registers only when the key is present. Billed against the key.
</details>

<details>
<summary><b>Gemini</b> (<code>gemini</code>) — API key</summary>

A lightweight in-daemon backend that talks to the Gemini API. Set `GOOGLE_API_KEY=…` (or `GEMINI_API_KEY`) in `~/.codeoid/.env`; it registers only when the key is present. For a fuller agent (streaming + tools) on the same key, use `gemini-cli` above.
</details>

### Accounts

Every backend that takes credentials can hold several named accounts: Claude subscriptions, gateways and API keys, ChatGPT sign-ins or API keys for Codex, Google sign-ins for Antigravity, and API keys for the Gemini CLI, OpenAI, Gemini, Qwen, pi, llama.cpp and each `oai:<name>` endpoint.
An account is only the credential, so a session switched to another account keeps its conversation.
Each backend has a built-in `default` account (the daemon's own login or environment) and a daemon default that sessions follow unless they pin one.
A change applies from the session's next turn.
See [docs/backend-accounts-design.md](docs/backend-accounts-design.md) for what each backend accepts.

```bash
codeoid account ls [--backend <id>]                  # names and kinds per backend — never a key
codeoid account login work --backend codex           # sign in (claude, codex or antigravity); --replace to redo one
codeoid account add-key team --backend qwen --base-url dashscope-intl   # key asked for without echo
codeoid account add-key box-key --backend oai:gpu-box --header x-team --no-key
codeoid account add-key keys --backend pi --key-var OPENROUTER_API_KEY
codeoid account add-gateway gw --base-url https://gateway.example.com   # Claude only
codeoid account add-token personal                   # Claude only: a token you already have (--api-key for a key)
codeoid account default work --backend codex         # the backend's daemon default
codeoid account use review work                      # switch a session, for the backend it is on now
codeoid account use review --follow-default [--backend <id>]
codeoid account rm work --backend codex
codeoid new review ~/src/app --provider codex --account work   # start a session on an account
```

`--backend` defaults to `claude` for `login`, `rm` and `default`, and to the session's current backend for `use`.
`codeoid new … --account <name>` creates a session on that account of the backend it starts on, and is refused if that backend has no such account.
A backend's default account can't be removed until another default is set, so the sessions following it never move to another credential.
A named Gemini CLI or Qwen account refuses to run in a workdir whose project files (a `.env`, or `.gemini/` or `.qwen/` settings) would redirect its key, and names the file; see [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the files each one checks.
In `codeoid tui`, `/account` opens the picker for the focused session's current backend: its named accounts, the built-in `default`, and following the daemon default.
`/account <name>` pins a named account, `/account default` pins the built-in one, and `/account --follow-default` follows the daemon default.
A backend without accounts refuses `/account` and says so.
The status bar shows the account when it matters: a pinned account, a daemon default other than the built-in one, or an account that no longer exists, which is shown in red because the next turn will fail.
Accounts for every backend can also be managed, and signed in, in the web Settings → Accounts tab.
Listing accounts requires `settings:read`; adding, removing, signing in, setting a default and choosing a session's account require `settings:write` from an undelegated token.

## Architecture

<p align="center">
  <img src="docs/architecture.png" width="840"
       alt="Codeoid architecture: stateless clients (Terminal TUI, Web UI, Telegram) attach to one Bun daemon that owns every session — Session Manager, Memory Engine, MCP server and ZeroID client — driving a provider backend per session over SQLite memory, with a ZeroID identity stamped on every action.">
</p>
<p align="center">
  <sub>Claude is the default backend; Codex, Gemini, OpenAI, pi, the Gemini CLI and Antigravity plug into the same session interface.</sub>
</p>

In one Bun process the daemon brokers everything between your clients and Claude, and owns three subsystems:

- **Session Manager** — per-session mode + write/exec budget, pinned files, the sub-agent tree, scrollback, and a JSONL transcript for crash-safe resume.
- **Memory Engine** — a chunker turns every tool call into a verbatim *episode*; a hybrid ranker (vectors + FTS5 BM25 + recency + path overlap) serves it back. Backed by SQLite (FTS5 + embeddings + file-read cache) and exposed to Claude as an **in-process MCP server** — `recall()`, `recall_file()`, `timeline()`.
- **ZeroID client** — registers the session's SPIFFE identity and mints attenuated tokens for each sub-agent. (Not initialized in [local mode](docs/local-mode.md) — that's the one subsystem the degraded posture turns off.)

Each session drives its own provider backend — the **Claude Agent SDK** by default, or Codex, Gemini, OpenAI, pi, or the Gemini CLI, all behind one `SessionProvider` interface (adding a backend is one factory + one `register()`).
The diagram above shows how the pieces fit.

Auth is a single seam: one `TokenVerifier` converts a bearer token into an `AuthContext`, and every enforcement site downstream reads that data without knowing which issuer produced it.
That's what lets local mode be a second *implementation* rather than a bypass — see [the design invariant](docs/local-mode.md#for-contributors--the-design-invariant).

Sessions are daemon-owned.
Clients are stateless; they attach, receive scrollback replay, and stream live deltas.
Detach and re-attach from anywhere.

## Features

Full detail — keybindings, slash commands, ranking weights, rotation thresholds — lives in **[docs/FEATURES.md](docs/FEATURES.md)**. The highlights:

**Memory & context**

- **[Cross-session memory](docs/FEATURES.md#cross-session-memory)** — every tool call, result, and reasoning block is stored verbatim as a retrievable *episode*, served back by a hybrid ranker (vectors + FTS5 + recency + path overlap). Claude gets `recall()`, `recall_file()`, and `timeline()`.
- **[Workspace memory index](docs/FEATURES.md#context-reduction-stack)** — a compact hot-files + topic-clusters + recent-sessions block auto-injected into every system prompt, so a fresh session starts already oriented.
- **[Three-layer context reduction](docs/FEATURES.md#context-reduction-stack)** — pre-entry CLI-output compression, backing-context auto-rotation, and verbatim recall. All lossless: recall returns the original bytes.

**Sessions & control**

- **[Multiple harnesses](docs/FEATURES.md#harnesses)** — Claude Code by default; Codex, Gemini, OpenAI, pi, the Gemini CLI and Antigravity drop in behind one provider interface. Fork a session onto a different backend and it resumes with the full conversation.
- **[Parallel sessions + git worktrees](docs/FEATURES.md#parallel-sessions--git-worktrees)** — run features side by side; branches share one workspace memory, anchored on `git-common-dir`.
- **[Execution modes](docs/FEATURES.md#execution-modes)** — `guarded` / `interactive` / `autonomous`, the last with a write-action budget that reverts to guarded when spent.
- **[Mid-turn streaming input](docs/FEATURES.md#mid-turn-streaming-input-vscode-parity)** — send a follow-up while Claude is still responding; `now` / `next` / `later` priority.
- **[Workstreams](docs/CONFIGURATION.md#setting-up-workstreams)** — group your work (a client, a team, a personal setup) so each session gets only its own MCP servers, credentials, folders and memory.
- **[Attachments](docs/FEATURES.md#attachments)** — `@file` mentions, one-shot `/context`, and persistent `/pin`; drag-drop in the web UI.

**Automation**

- **[Routines](docs/routines.md)** — agents that run on a schedule, from an API call, or on demand, on your own machine and any backend. A shell *check* gates each run, so a routine with nothing to do costs nothing; an agent with nothing to report stays `[SILENT]`. Spend, time and tool budgets are enforced by the daemon, and every run is a session you can open from your phone and approve.

**Identity & resilience**

- **[Cryptographic identity per agent + sub-agent](docs/FEATURES.md#identity-chain)** — ZeroID SPIFFE/WIMSE URIs stamped on every tool call; `/who` prints the full delegation chain, and revoking the parent kills it. (ZeroID posture only — [local mode](docs/local-mode.md) trades this away by design.)
- **[Production resilience](docs/FEATURES.md#production-resilience)** — retry-with-fallback, graceful shutdown, transcript-based resume, rate limiting, keep-warm interrupt, and never-lose-message persistence.

### Interfaces

One daemon, one source of truth, four ways in: the [terminal cockpit](docs/FEATURES.md#terminal-client) (shown at the top), a browser, Telegram, and [Slack](docs/slack.md).
[Device handoff](docs/FEATURES.md#device-handoff) lets you start on one and pick the session up on another — scrollback replays.

<p align="center">
  <img src="docs/screenshots/web-ui.webp" width="820"
       alt="Codeoid web UI in a browser: a session list down the left, the live log of the active session in the center, and a metrics bar across the top showing turns, tokens, cache reads, and cumulative cost.">
</p>
<p align="center">
  <sub>The SolidJS web UI at <code>localhost:7400/ui</code> — session list on the left, live log in the center, a metrics strip on top (turns, tokens, cache reads, cumulative cost).</sub>
</p>

<p align="center">
  <img src="docs/screenshots/telegram.webp" width="360"
       alt="Codeoid Telegram mini app on a phone showing a live session log, a header with uptime, context occupancy, and cost, and a command input at the bottom.">
</p>
<p align="center">
  <sub>The same session on a phone, in the Telegram mini app — identical scrollback, a live header, served by the bot over the same WebSocket.</sub>
</p>

Full keybindings, slash commands, and the Telegram command set → **[docs/FEATURES.md](docs/FEATURES.md#terminal-client)**.

## Configuration

Codeoid reads `~/.codeoid/config.json` and environment variables; env-only secrets (like the Telegram bot token) live in `~/.codeoid/.env` so they survive daemon restarts.
Every client action is gated by a permission scope — identically in both auth postures — and on the ZeroID path scopes attenuate into revocable read-only share tokens for teammates.

→ **[Configuration & permission scopes](docs/CONFIGURATION.md)** — every environment variable, the `config.json` schema, the `~/.codeoid/.env` file, and the full scope list.
→ **[Local mode](docs/local-mode.md)** — the no-ZeroID posture in full.

## CLI reference

Commands below use the global install (`codeoid`). From a source checkout, replace `codeoid` with `bun src/cli.ts`.

```bash
codeoid start [--port 7400] [--host 127.0.0.1] [--no-telegram] [--no-web]
  --local                                            #   no ZeroID: mint a token, loopback only, no login
  --local-allow-remote                               #   allow --local on a non-loopback bind (unsafe)

codeoid login [key] [--zeroid <preset|url>]          # save + verify a ZeroID key
codeoid tui                                          # Launch the cockpit TUI
codeoid ls                                           # List sessions
codeoid new <name> [workdir]                         # Create session
  --worktree <branch>                                #   auto-spawn a git worktree
  --repo <path>                                      #   worktree source (default: cwd)
  --worktree-dir <path>                              #   override target dir
  --provider <id>                                    #   pick a backend for this session
  --account <name>                                   #   run it on that backend's account (default: the backend's default)
codeoid attach <session>                             # Readline streaming attach
codeoid send <session> <message...>                  # One-shot send
codeoid interrupt <session>                          # Interrupt
codeoid approve <session> [--deny]                   # Show a pending tool call in full, confirm, approve / deny
  --pick <n> | --id <approvalId>                     #   which call, when several wait (--id is stable, for scripts)
  --yes                                              #   skip the confirm prompt (required off a terminal)
  --pick <n>  --yes                                  #   which one when several wait; skip the confirm
codeoid destroy <session>                            # Destroy
codeoid turns <session>                              # List turns, numbered (for --at N)
codeoid open <session> <file> [--output p | --stdout] # Open an image from its workdir in your viewer, or save any file (docs/images.md)
codeoid fork <session> [--at N] [--backend id]       # Fork (after prompt N, with its files)
codeoid undo <session> [files [yes|force]]           # Take back the last message
codeoid compare run <session> --with claude,codex <prompt...>  # Same prompt on 2–4 backends, side by side
codeoid compare show|ls|keep …                       #   results; keep one [--discard-others]
codeoid routine add <name> --prompt … [--cron|--every|--at] [--check <cmd>]  # scheduled / triggered agent runs
codeoid routine ls | show | runs | run [--wait] | edit | pause | resume | rm | cancel <runId> | token | preview
codeoid account ls [--backend <id>]                  # Accounts for every backend (see Accounts above)
codeoid account login <name> [--backend claude|codex] [--replace]
codeoid account add-key <name> --backend <id> [--base-url <u>] [--header <h>] [--no-key] [--key-var <v>] [--replace]
codeoid account add-gateway <name> --base-url <u> [--header <h>] | add-token <name> [--api-key] | add-bedrock <name> [--base-url <u>] [--set NAME[=value]] [--from-settings <file>] [--replace]   # Claude
codeoid account default|rm <name> [--backend <id>]
codeoid account use <session> [name] [--backend <id>] [--follow-default]
codeoid mcp reconnect <session> <server>             # redial a session's MCP server that's down
codeoid mcp adopt <server> [--session <s>] [--url <u>]  # have codeoid sign in to a server from Claude's config
codeoid mcp signin <server> [--callback-url <u>]        # sign in to an OAuth server in codeoid's registry
```

## Development

```bash
bun install              # install deps
bun run dev              # run daemon with --watch
bun run build            # build to dist/
bun run typecheck        # type check
bun run lint             # lint with biome
bun test                 # run unit tests (memory, attachments, etc.)
```

### Key files

| Area | File |
|---|---|
| CLI + command routing | [src/cli.ts](src/cli.ts) |
| Daemon HTTP + WebSocket | [src/daemon/server.ts](src/daemon/server.ts) |
| Auth seam (verifier interface) | [src/daemon/verifier.ts](src/daemon/verifier.ts) |
| ZeroID verification | [src/daemon/auth.ts](src/daemon/auth.ts) |
| Local mode (no-ZeroID posture) | [src/daemon/local-auth.ts](src/daemon/local-auth.ts) |
| Session orchestration | [src/daemon/session-manager.ts](src/daemon/session-manager.ts), [src/daemon/session.ts](src/daemon/session.ts) |
| Memory engine | [src/daemon/memory/](src/daemon/memory/) |
| Attachments + limits | [src/daemon/attachments.ts](src/daemon/attachments.ts) |
| Git worktree helper | [src/worktree.ts](src/worktree.ts) |
| Web UI server (serves `web/dist` at `/ui`) | [src/frontends/web-ui/index.ts](src/frontends/web-ui/index.ts) |
| Web UI app (SolidJS) | [web/](web/) |
| Telegram bot | [src/frontends/telegram/index.ts](src/frontends/telegram/index.ts) |
| Built-in TUI (Ink, legacy fallback) | [src/tui/](src/tui/) |
| Native TUI (Rust, recommended) | [highflame-ai/codeoid-ui](https://github.com/highflame-ai/codeoid-ui) |
| Protocol types | [packages/protocol/src/types.ts](packages/protocol/src/types.ts) |

## Contributing & security

PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
For vulnerabilities, see [SECURITY.md](SECURITY.md) (please don't open public issues for security).

## License

[MIT](LICENSE) © Codeoid

---

Powered by [ZeroID](https://github.com/highflame-ai/zeroid) with pluggable agent backends (default [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript)).
Terminal cockpit: [codeoid-tui](https://github.com/highflame-ai/codeoid-ui).
