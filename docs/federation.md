# Federation: one fleet across several machines

One daemon is the **hub**. Every other machine runs its own daemon as a
**satellite** and dials the hub. The hub's fleet board, `codeoid ls`, the
conductor's `fleet_*` tools and `machine_map` then cover every machine, and the
conductor can send work to a session on another machine or spawn a worker there.

The design, and why it is shaped this way, is in
[federation-design.md](federation-design.md). This page is how to set it up and
what to expect.

## Requirements

- Every daemon runs with ZeroID auth (`codeoid login`), in the same account and
  project. A `--local` daemon refuses to start as a hub or a satellite.
- A satellite must be able to reach the hub. The hub never dials a satellite, so
  a satellite behind NAT or a firewall works.
- The link is TLS (`https://`), with two exceptions: a hub on loopback, and a hub
  on a private network when you say so (see [Over a VPN or tailnet](#over-a-vpn-or-tailnet)).

## Set up

On the machine that will be the hub:

```bash
codeoid federation hub            # writes federation.role = "hub"
codeoid start                     # restart the daemon
```

On each other machine:

```bash
codeoid login                                  # if you haven't
codeoid federation join https://hub.example.com
codeoid start                                  # restart the daemon
```

Back on the hub:

```bash
codeoid federation status
# Role: hub (hub)
# - hub (hub) · hub · live · L1 · 2 session(s) · last seen …
# - laptop (laptop) · satellite · live · L1 · 1 session(s) · last seen …
```

`join` takes `--machine-id <id>` (default: the host name) and `--label <name>`
(what the board shows). `codeoid federation leave` turns a machine back into a
standalone daemon.

### Over a VPN or tailnet

codeoid serves plain HTTP. When the hub is reachable only over your VPN or
tailnet, the network already encrypts the link, and you can join without putting
TLS in front of the hub:

```bash
codeoid federation join http://100.101.102.103:7400 --insecure
codeoid federation join http://hub.tailnet.ts.net:7400 --insecure
```

`--insecure` (`federation.allowInsecureUpstream`) allows plain `ws://` only to a
private address or name: RFC 1918, `100.64.0.0/10`, link-local, unique-local
IPv6, `*.ts.net`, `*.local`, `*.lan`, `*.internal`, `*.home.arpa`, or a bare
host name. A name is resolved before the link is opened, and the link is
refused if any address it resolves to is public. It never applies to a public
address. For anything else, put a TLS
front on the hub (a reverse proxy, Tailscale Serve) and join with `https://`.

The hub must listen on an address the satellites can reach (`codeoid start
--host <vpn address>`).

## What a satellite's identity is

`codeoid federation join` registers a ZeroID identity for the machine
(`codeoid-machine-<id>`), allowed one scope: `fleet:replicate`. Its key is
stored in `federation.machineKey` in `config.json` (mode 600). The daemon
exchanges it for short-lived tokens and renews the link's token before it
expires, so a link stays up across token lifetimes.

- The hub accepts a satellite link only from such a token: `fleet:replicate`
  and nothing else, not delegated. Your own login token is refused there, even
  if it were granted the scope.
- A machine id belongs to the identity that first connected with it. Joining
  again keeps the stored identity. `--new-identity` registers another one, which
  the hub refuses for the same machine id; use it with a new `--machine-id`.
- To cut a machine off, deactivate its identity in ZeroID. Its link ends when
  its current token expires.
- If your key can't register identities, create a key with the
  `fleet:replicate` scope where you manage keys and run
  `codeoid federation join <hub> --key` to paste it.

## What crosses the link

A satellite sends the hub, for its own tenant only:

- its sessions' names, folders, status, backend and model;
- answers to the conductor's recall (episode summaries), and its machine map
  (workspace, branch, clean or dirty, session counts);
- how each task the hub assigned it ended.

Sessions and text of a `closed` workstream never leave the satellite. Raw
transcripts are never sent.

## Work the hub sends

When the conductor on the hub sends to a session on another machine, or spawns
a worker there (`fleet_send` / `fleet_spawn` with `machine`), the owner approves
it on the hub, and the approval card names the machine.

The satellite then decides for itself whether to run it, and runs it as its own
dispatch worker:

- It refuses at once what it couldn't run: a folder that doesn't exist there, a
  backend it doesn't have, a workstream its own rules don't allow, a session it
  doesn't have. The hub marks the task failed with that reason.
- A prompt sent to an existing session goes in as any prompt does: a guarded
  session still asks before its tools run. It is refused for a session that is
  autonomous without an enforced sandbox, a collaboration's child, a loop's
  worker, and a `closed` workstream's session. Those take prompts from their own
  machine only.
- Nothing is spawned into a `closed` workstream from another machine.
- A spawned worker runs unattended, so only inside a sandbox that is enforced on
  the satellite ([sandbox.md](sandbox.md)), under the satellite's worker cap and
  tool budget (`dispatch.*`).
- A confirmation given on the hub's card (a workstream override) doesn't carry
  over: the satellite's own workstream rules decide.
- The satellite retries it as it does its own tasks (`dispatch.failureLimit`).
  What it gives up on is marked blocked on the hub, and the hub doesn't run it
  again: a second run on top of a first that already edited files is yours to
  decide.

If the satellite's daemon restarts mid-task, it tells the hub the task is still
running when it reconnects, continues the worker, and reports the result when it
ends. If the link drops, results are kept and sent when it returns. While a
machine is offline, tasks pinned to it wait without using up their attempts.

## Settings

| Key | Env | Meaning |
| --- | --- | --- |
| `federation.role` | `CODEOID_FEDERATION_ROLE` | `standalone` (default), `hub`, or `satellite` |
| `federation.upstream` | `CODEOID_FEDERATION_UPSTREAM` | A satellite's hub URL |
| `federation.machineId` | `CODEOID_FEDERATION_MACHINE_ID` | This machine's id (hub: `hub`; satellite: the host name) |
| `federation.machineLabel` | | The name the board shows |
| `federation.machineKey` | `CODEOID_FEDERATION_MACHINE_KEY` | A satellite's machine key (`fleet:replicate` only) |
| `federation.allowInsecureUpstream` | `CODEOID_FEDERATION_ALLOW_INSECURE` | Plain `ws://` to a private-network hub |
| `federation.heartbeatIntervalMs` | | How often a satellite says it is alive (15 s) |
| `federation.staleGraceMs`, `offlineGraceMs` | | When the hub shows a quiet machine as stale (45 s), then offline (2 min) |
| `federation.recallTimeoutMs` | | How long the hub waits for a satellite's recall answer (1.5 s) |

A daemon whose role is `satellite` with no `upstream` or `machineKey` refuses to
start and says to run `codeoid federation join`.

## Not there yet

- **Opening a satellite's session from the hub.** The hub lists a satellite's
  sessions, and the conductor can send to them and interrupt them. Attaching,
  watching and answering approvals from the hub's UI isn't built: connect to
  that machine's own daemon for those.
- **Memory cards across machines.** Recall across machines works (each
  satellite answers from its own memory). The card mirror on the hub isn't wired.
- **Cutting a live link at once.** Deactivating a machine's identity takes
  effect when its current token expires, not immediately.
- **Removing a machine from the hub's list**, and cancelling a task pinned to a
  machine that will never return.
