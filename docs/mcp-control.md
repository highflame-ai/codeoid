# Driving codeoid from another agent (`/mcp/control`)

codeoid can be driven by an outside agent over MCP.
Claude Code, Cursor, Codex, or a CI job mounts one URL and can then list your sessions, read what they did, and prompt them, with every call checked and recorded under the caller's identity.

It is off by default.

## Turn it on

In `~/.codeoid/config.json`:

```json
{
  "mcpControl": {
    "enabled": true,
    "allowActions": false
  }
}
```

Restart the daemon.
With `allowActions: false` the endpoint is observe-only: it can list sessions, read transcripts and usage, and wait for a session to finish.
Set `allowActions: true` to also let callers create, prompt, interrupt, and destroy sessions.

For a single run, the env switches override the file: `CODEOID_MCP_CONTROL_ENABLED=true` and `CODEOID_MCP_CONTROL_ACTIONS=true`.

| Key | Default | Meaning |
| --- | --- | --- |
| `mcpControl.enabled` | `false` | Mount `/mcp/control`. Off means the path returns 404. |
| `mcpControl.allowActions` | `false` | Expose `create_session`, `send_message`, `interrupt_session`, `destroy_session`. |
| `mcpControl.requireDelegated` | `false` | Accept only delegated agent tokens (delegation depth 1 or more), so every caller is its own principal in the ZeroID tree rather than borrowing a person's token. |
| `mcpControl.allowedOrigins` | `[]` | Browser origins allowed to call the endpoint. Empty refuses any request that carries an `Origin` header, which blocks DNS-rebinding attacks from web pages. MCP clients that are not browsers send no `Origin`. |
| `mcpControl.maxWaitSeconds` | `120` | The longest a `wait` may block (1–600). |

## Connect Claude Code

```bash
codeoid mcp config --scopes operate
```

prints an entry for `.mcp.json`:

```json
{
  "mcpServers": {
    "codeoid": {
      "type": "http",
      "url": "http://127.0.0.1:7400/mcp/control",
      "headersHelper": "codeoid mcp headers --scopes operate"
    }
  }
}
```

The helper prints a fresh `Authorization` header each time Claude Code connects, and again after a `401`.
That matters because a ZeroID token is short-lived; nothing has to be pasted, and nothing goes stale.
Any MCP client that accepts a static header works too: run `codeoid mcp headers` and copy the value.

`--scopes` narrows the token at ZeroID, in the token itself:

| Preset | Scopes | Lets the caller |
| --- | --- | --- |
| `observe` (default) | `session:list`, `session:watch` | list, read transcripts and usage, wait |
| `operate` | observe + `session:create`, `session:send`, `session:interrupt` | also create, prompt, and stop sessions |
| `full` | operate + `session:destroy` | also destroy sessions |

An explicit comma-separated list works too.
No preset includes `session:approve`, and the endpoint has no approve tool at all.
A connector you approve with autonomy (below) carries `session:approve` for one purpose: starting a session in autonomous mode.

A local-mode daemon (`codeoid start --local`) has one token that carries every scope, so `--scopes` cannot narrow it; the helper says so on stderr.

## Connect Claude as a connector (Claude Duet, the Claude apps)

The Claude apps, Claude Duet included, reach MCP servers through custom connectors.
A connector is called by Anthropic's cloud, not your phone, so the daemon must be reachable at a public HTTPS address, and it signs in with OAuth.
codeoid serves that sign-in itself; nothing is stored at Anthropic but the tokens codeoid issues.

1. **Publish the daemon.** Put it behind an HTTPS tunnel or reverse proxy (cloudflared, Tailscale Funnel, Caddy), for example at `https://codeoid.example.com`.
2. **Turn it on** (owner token; settings drawer → Fleet & Dispatch → External control (MCP), or the terminal), then restart the daemon:

   ```bash
   codeoid settings set mcpControl.enabled true
   codeoid settings set mcpControl.allowActions true
   codeoid settings set mcpControl.oauth.enabled true
   codeoid settings set mcpControl.oauth.publicUrl https://codeoid.example.com
   ```

   Env: `CODEOID_MCP_CONTROL_OAUTH=true`, `CODEOID_MCP_CONTROL_PUBLIC_URL=…`.
   Behind a tunnel or reverse proxy on the same host, also set `mcpControl.oauth.clientIpHeader` (in `~/.codeoid/config.json`) to the header it puts the caller's address in (`cf-connecting-ip` for cloudflared; `x-forwarded-for` for a proxy that appends to it, whose last entry is used), so the sign-in endpoints' rate limits are per caller rather than one bucket shared by everyone. It is read only from a loopback peer, and only set it when your proxy always writes that header: otherwise a caller can send their own.
3. **Add the connector** at claude.ai → Settings → Connectors → Add custom connector, URL `https://codeoid.example.com/mcp/control`. Leave the OAuth client fields empty: Claude registers itself.
4. **Approve the sign-in.** Claude opens codeoid's sign-in page, which shows a code such as `K7QM-3XPD`. Type that code into the web UI (Settings → Connections) or a terminal:

   ```bash
   codeoid mcp connections ls
   codeoid mcp connections approve K7QM-3XPD               # list, read, create, prompt, stop
   codeoid mcp connections approve K7QM-3XPD --autonomous  # also start autonomous (sandboxed) sessions
   codeoid mcp connections approve K7QM-3XPD --autonomous --git          # and let sessions it makes use your git remotes
   codeoid mcp connections approve K7QM-3XPD --autonomous --unsandboxed  # and prompt your autonomous sessions without a sandbox
   ```

   The code appears only on that page, never in codeoid's list of waiting sign-ins, so typing it proves you are looking at the sign-in you opened. Never type a code someone sent you: that would connect their Claude to your sessions. The page returns to Claude by itself.

Then ask Claude, on any device, to "start a codeoid session in ~/project and fix the failing test".
A tool call the session's mode doesn't run unasked still waits for you in codeoid (web UI, Telegram, `codeoid approve`); Claude sees `waiting_approval`.

**What a connection is.** It acts as you, delegated (`delegatedBy` is you): operate scopes, plus `session:approve` only when approved with autonomy, and never a scope the approving token lacks.
Delegated means everything owner-only stays refused to it: settings, sandbox changes, approving a tool call, accounts.
Without autonomy it can't prompt a session you made autonomous either. With autonomy it can, but only while that session's sandbox is on and enforced, without container-runtime access, and not working in your home directory (unless you allow it more, below); and it never makes such a session autonomous itself. The same holds for every delegated caller of `/mcp/control` (an agent's token); your own token, however narrow, isn't delegated and prompts your sessions as before.

**What else you can allow it.** Two permissions, each off unless you turn it on; a connection from before they existed has neither.
Turn them on or off when you approve, or later on a live connection, with no new sign-in: Settings → Connections, or

```bash
codeoid mcp connections ls                               # each connection's id and what it may do
codeoid mcp connections permit <id> --git                # --no-git takes it back
codeoid mcp connections permit <id> --unsandboxed        # asks you to confirm; --no-unsandboxed takes it back
```

- **git:** sessions *it makes* may use the git remotes *you connected* ([the git gateway](sandbox.md#git-fetch-and-push-the-git-gateway)): fetch, push branches of their own, and, on a remote you connected with `--pull-requests`, open pull requests as you and read their checks.
  The gateway's rules are the same as for your own sessions: never a protected or default branch, a force push, a delete or a tag, and no credential in the sandbox.
  In autonomous mode these sessions push and open pull requests without asking you; in guarded mode you're asked for each.
  It covers sessions the connection made before you turned it on, back to the first release that records which connection made a session; older ones say nothing of it and stay without git.
  Its sessions keep git only as long as the connection lives: once it ends (revoked, or `grantDays` up) they lose it, and adding the connector again makes a new connection that doesn't take them over. Start new ones, or push yourself.
  Off is not a wall for a connection you gave autonomy: it may prompt *your own* sandboxed autonomous sessions, and those use your remotes as they do for you.
- **unsandboxed:** it may also prompt *your own* autonomous sessions that no enforced sandbox holds: sandbox off or not running, Docker access, or your home as the workspace.
  **Whatever it asks there runs as you on that machine**, with your files and your logins, and without asking you. That includes everything the sandbox and the git gateway keep from it, and codeoid's own settings.
  It goes with autonomy (`--autonomous`), and it only prompts: the connection still can't turn a sandbox off or make a session without one autonomous. Someone else's session is never covered.
  A session comes back guarded after a daemon restart: make it autonomous again yourself, or its tool calls wait for you.

Both are checked on every call and every git request, so taking one back, or revoking the connection, stops it at once (a turn already running goes on: interrupt it).
Only your own undelegated token with `settings:write` can turn them on: a connection's token is refused.
Changes are audited (`mcp.oauth.approve`, `mcp.oauth.permissions`); each call's `mcp.control.call` row names the connection, with `unsandboxed=1` when it prompted a session that way.

Its access token lasts `mcpControl.oauth.accessTokenMinutes` (60) and is accepted at `/mcp/control` only, never at the WebSocket or anywhere else. Its refresh token lasts `refreshTokenDays` (30) and rotates on each use. A refresh token used again more than 10 seconds after its first use revokes the connection; sooner, it is taken for the client retrying and only refused. The connection itself ends `grantDays` (90) after its approval, however often it refreshed: add the connector again then.
`codeoid mcp connections revoke <id>` (or Revoke in the panel) stops it at once.
Tokens are stored as hashes. Registrations, sign-ins, approvals, declines, token issues from a code, revocations and refresh-token reuse are audited (`mcp.oauth.*`); routine refreshes aren't.

**Redirects.** Sign-in returns only to `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`, a loopback address (a local MCP client), or what you list in `mcpControl.oauth.redirectUris`. Any other client is shown an error, never redirected.

**Behind an access proxy (Cloudflare Access and similar).** Anthropic's cloud can't sign in to your proxy, so the machine endpoints must bypass it; codeoid's own OAuth guards them. Bypass:

- `/mcp/control`
- `/.well-known/oauth-protected-resource` (and below it)
- `/.well-known/oauth-authorization-server` (and below it)
- `/mcp/oauth/register`
- `/mcp/oauth/token`

Keep `/mcp/oauth/authorize` behind the proxy if you like: it opens in your own browser, so the proxy's sign-in is one more check that it is you.

## Tools

| Tool | Kind | Needs | What it does |
| --- | --- | --- | --- |
| `list_sessions` | observe | `session:list` | Sessions in your tenant, with status, backend, workdir, and token/cost usage. |
| `get_session` | observe | `session:list` | One session, plus the tool calls it is waiting on its owner to approve (with `session:watch`). |
| `read_transcript` | observe | `session:watch` | Messages, newest page first; pass the returned `before` cursor to page back. |
| `get_usage` | observe | `session:list` | Usage for one session, or daily totals across yours (daily totals come from the memory store; with memory off they read zero). |
| `wait_for_session` | observe | `session:list` | Block until the session stops working: its turn ended, or it is waiting on its owner. |
| `list_workdirs` | observe | `session:list` | The folders your sessions work in, most recently used first (at most 30): where a new session can go. |
| `create_session` | act | `session:create` | A plain session: name, workdir, and optionally backend, model and `mode`. `mode: "autonomous"` (needs `session:approve`) runs its tool calls without asking, inside its OS sandbox, up to `maxToolCalls` (default 200); where autonomy is refused the session stays guarded and the reply says why (`autonomousRefused`). |
| `send_message` | act | `session:send` | Prompt a session. With `wait: true`, returns the reply. `idempotencyKey` makes a retried send deliver once. |
| `interrupt_session` | act | `session:interrupt` | Stop the current turn. |
| `destroy_session` | act | `session:destroy` | Destroy the session and its transcript. |

Sessions are addressed by id or by exact name; an ambiguous name is refused with the matching ids.
`tools/list` shows only the tools the caller's token can use.

A typical CI step: `create_session`, then `send_message` with `wait: true`, then read `outcome`:

- `idle`: the turn finished; `reply` holds what the agent said.
- `waiting_approval` or `waiting_dialog`: the agent wants to do something its owner has to approve. The caller cannot approve it; tell a person.
- `error`: the turn failed; `notices` carries the system messages that explain why.
- `still_working`: the wait timed out; call `wait_for_session` again.
- `destroyed`: the session was destroyed while you waited.
- `wait_failed`: the prompt was delivered, but waiting for it failed (`error` says why). Do not resend; follow up with `wait_for_session`.

Once the prompt has been delivered, `send_message` always reports `sent: true`, even if waiting fails afterwards, so a retry never delivers it twice.
If the daemon does not confirm the send in time, the tool fails with `send_unconfirmed`: the prompt may still be delivered, so retry only with the same `idempotencyKey`.

Each caller may hold 16 waits at once; past that, poll `get_session` instead.
A wait with no `timeoutSeconds` lasts 40 seconds (at most `maxWaitSeconds`), short enough for a connector's tool-call deadline.

## Security model

This endpoint can start agents and prompt them, so it gets no shortcuts.

- **Same authentication.** The bearer token is verified on every request by the same verifier the WebSocket handshake uses: a ZeroID JWT, or the local-mode token. There is no separate key. The token is read only from the `Authorization` header, never from the URL.
- **Same authorization.** Each tool becomes an ordinary protocol message, checked by the protocol schema and handled by the same function that enforces scopes and tenancy for every WebSocket client. A token that cannot create a session over WebSocket cannot create one here.
- **Driving is not authorizing.** There is no approve tool. A session prompted through this endpoint still parks every guarded tool call (a shell command, a file write) on its owner's approval, exactly as if the prompt had been typed.
- **Sessions something else is steering are off limits for actions.** The conductor, its workers, a collaborative goal's orchestrator and role children, and a session a live SDLC pipeline run is driving are steered by codeoid itself; this endpoint can read them but not prompt, interrupt, or destroy them. A pipeline's session becomes an ordinary session again once its run finishes. Because that check needs the target's role, every act tool also requires `session:list`; all three presets include it.
- **Plain sessions only.** `create_session` accepts a name, workdir, backend, model and mode, and nothing else: no roles, collaborations, or packs. Autonomous mode is the same `session.set_mode` the web UI sends: it needs `session:approve`, and it is refused where the session's OS sandbox doesn't run.
- **Forged tokens are cheap to refuse.** A token naming a signing key the daemon has not seen is checked against the list of key ids the issuer publishes, which the daemon re-reads at most once every 10 seconds; a key the issuer does not publish is refused without contacting it again. So a flood of forged tokens costs at most one read of the issuer's keys per 10 seconds, over this endpoint or the WebSocket handshake, and a token signed by a known key is never slowed.
- **Every call is attributed.** Each call writes an `mcp.control.call` audit row under the caller's subject, with the delegating principal for an agent token and the outcome, alongside the rows the ordinary path writes (`session.send`, `session.create`, …). A prompt sent by an agent appears in the transcript as that agent's message.

### Known limits

- A connector's sign-in is approved by its pairing code, not by a login at the page: anyone who reaches the sign-in page can start one, but nothing is granted until you type its code. Pending sign-ins expire after 10 minutes; at most 3 wait from one address and 50 in all. Ten wrong codes in 10 minutes pause your approvals for a while.
- Waiting sign-ins aren't tied to a tenant until approved, so on a shared daemon every owner sees each one's client name and host (never its code).
- A connection's grant doesn't follow your ZeroID key: revoking the key leaves a connection you approved working until you revoke it or it ends (`grantDays`).
- A registered client is forgotten an hour after registering once no connection uses it and none ended in the last 30 days; at most 200 are kept. A connection that has ended (revoked, `grantDays` up) stops being listed and its tokens are deleted.
- Revocation takes effect when the token is next verified, which is every request, but a revoked ZeroID token that has not expired is still accepted until expiry, as it is on a WebSocket connection.
- `requireDelegated` needs tokens minted by delegation (RFC 8693). `codeoid mcp headers` exchanges the configured API key, so the caller's identity is the key's identity. A handshake in which each external agent exchanges its own credential for a codeoid-scoped delegated token is the next step.
- Responses are single JSON documents, so there is no progress stream; long work is followed with `wait_for_session`.
- `read_transcript` with a `before` cursor that is not in the session's memory scans its on-disk transcript (bounded at 64 MB and 5 seconds), as the WebSocket `scrollback.page` does. A caller can repeat that scan; throttling it is a follow-up.
