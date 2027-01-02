/**
 * SQLite-backed persistence for session metadata and audit log.
 *
 * Uses Bun's built-in SQLite (no native addon dependency).
 */

import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { EFFORT_LEVELS, type EffortLevel, type ModelInfo, type PushPlatform, type SessionInfo, type SessionStatus } from "../protocol/types.js";

// ── Dispatch queue types (P4) ─────────────────────────────────────────────

export type DispatchTaskStatus =
  | "queued"
  | "claimed"
  | "running"
  /**
   * Parked on something outside the worker — an approval outside a loop's
   * permission profile, say. Non-terminal, and deliberately invisible to
   * reclaim: a held task is not a dead claim, it is one waiting on a person,
   * and reclaiming it would burn the attempt for the human's response time.
   */
  | "held"
  | "done"
  | "failed"
  | "blocked";

/**
 * `attempt` is one bounded attempt of a loop run (docs/loop-engineering-design.md
 * §5). It rides the same queue as send/spawn — the dispatcher stays the sole
 * scheduler of worker attempts — but its lifecycle belongs to the loop host:
 * no fleet events, no teardown on finish, and a reclaim is terminal.
 */
export type DispatchTaskKind = "send" | "spawn" | "attempt";

export interface DispatchTaskRow {
  id: string;
  accountId: string;
  projectId: string;
  kind: DispatchTaskKind;
  shape: "ship" | "scout";
  targetSession: string | null;
  workdir: string | null;
  prompt: string;
  /**
   * Backend the spawned worker runs on. NULL = the daemon default provider,
   * which is what every task written before per-role backends carried.
   * Ignored for `kind: "send"` — that delivers into an existing session which
   * already has a provider of its own.
   */
  provider: string | null;
  /** Per-child model, already resolved against `provider`. NULL = provider default. */
  model: string | null;
  /**
   * A spawn's target home workstream (workstreams §10), checked when queued
   * and again at claim. NULL = the folder's (every task before W4).
   */
  workstream: string | null;
  /** The spawn's card confirmed an override or an `ask` folder (its approval card said so). */
  workstreamOverride: boolean;
  /** The config revision that confirmation was given at: it holds only at that one. */
  workstreamRevision: string | null;
  /** Federation machine id this task is pinned to (federation-design.md §8); NULL = hub-local. */
  machineId: string | null;
  /** True when parked waiting for its offline machine to return (§8.2). */
  parked?: boolean;
  /**
   * On a satellite: the hub's task this row runs, and the claim generation the
   * hub assigned it under (federation-design.md §8). NULL = this daemon's own.
   */
  originTaskId: string | null;
  originGeneration: number | null;
  status: DispatchTaskStatus;
  attempts: number;
  failureLimit: number;
  claimOwner: string | null;
  claimedAt: number | null;
  notBefore: number | null;
  workerSessionId: string | null;
  resultDigest: string | null;
  error: string | null;
  createdBy: string;
  /**
   * Dispatch group this task belongs to (the barrier, §7). NULL = standalone,
   * which is every task queued before panels existed — those keep emitting
   * their own completion event, ungrouped.
   */
  groupId: string | null;
  /**
   * 1-based position within the group, as fanned out. Stored rather than
   * derived: every member is inserted in the same transaction with the same
   * `created_at`, so a timestamp sort falls back to the random UUID and the
   * "member 1 of 3" labels in a joined digest would shuffle between reads.
   */
  groupOrdinal: number | null;
  /** Loop run this attempt belongs to. NULL for every non-attempt task. */
  runId: string | null;
  /** The loop's own attempt record. NULL for every non-attempt task. */
  attemptId: string | null;
  /**
   * Claim generation — bumped on every claim and every reclaim. A worker's
   * result is accepted only for the generation it was started under, so a
   * worker replaced after a reclaim cannot complete or fail the task its
   * successor now owns (§6 "Restart guarantees"). 0 = never claimed, which is
   * what every row written before generations existed reads as.
   */
  generation: number;
  /**
   * Epoch ms a `held` task's hold lapses. A hold occupies a worker session and
   * counts against the worker cap, so it must not be able to do so forever:
   * past this, reclaim treats the hold as dead. NULL unless held.
   */
  heldUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DispatchEventRow {
  id: number;
  accountId: string;
  projectId: string;
  taskId: string;
  /**
   * `group_done` is the BARRIER's merged completion for a whole dispatch group
   * (§7). Its members emit nothing individually, so a panel produces exactly
   * one event no matter how wide the fan-out.
   */
  type: "task_done" | "task_failed" | "task_blocked" | "group_done";
  digest: string;
  createdAt: number;
}

interface RawDispatchRow {
  id: string;
  account_id: string;
  project_id: string;
  kind: DispatchTaskKind;
  shape: "ship" | "scout";
  target_session: string | null;
  workdir: string | null;
  prompt: string;
  provider: string | null;
  model: string | null;
  status: DispatchTaskStatus;
  attempts: number;
  failure_limit: number;
  claim_owner: string | null;
  claimed_at: number | null;
  owner_daemon: string | null;
  not_before: number | null;
  worker_session_id: string | null;
  result_digest: string | null;
  error: string | null;
  created_by: string;
  group_id: string | null;
  group_ordinal: number | null;
  run_id: string | null;
  attempt_id: string | null;
  generation: number;
  held_until: number | null;
  workstream?: string | null;
  workstream_override?: number | null;
  workstream_revision?: string | null;
  machine_id?: string | null;
  parked?: number | null;
  origin_task_id?: string | null;
  origin_generation?: number | null;
  created_at: number;
  updated_at: number;
}

function rowToDispatchTask(r: RawDispatchRow): DispatchTaskRow {
  return {
    id: r.id,
    accountId: r.account_id,
    projectId: r.project_id,
    kind: r.kind,
    shape: r.shape,
    targetSession: r.target_session,
    workdir: r.workdir,
    prompt: r.prompt,
    // Pre-upgrade rows have no column at all; `?? null` normalizes both the
    // missing-column undefined and a stored NULL to the same "use default".
    provider: r.provider ?? null,
    model: r.model ?? null,
    workstream: r.workstream ?? null,
    workstreamOverride: r.workstream_override === 1,
    workstreamRevision: r.workstream_revision ?? null,
    machineId: r.machine_id ?? null,
    parked: r.parked === 1,
    originTaskId: r.origin_task_id ?? null,
    originGeneration: r.origin_generation ?? null,
    status: r.status,
    attempts: r.attempts,
    failureLimit: r.failure_limit,
    claimOwner: r.claim_owner,
    claimedAt: r.claimed_at,
    notBefore: r.not_before,
    workerSessionId: r.worker_session_id,
    resultDigest: r.result_digest,
    error: r.error,
    createdBy: r.created_by,
    groupId: r.group_id ?? null,
    groupOrdinal: r.group_ordinal ?? null,
    runId: r.run_id ?? null,
    attemptId: r.attempt_id ?? null,
    generation: r.generation ?? 0,
    heldUntil: r.held_until ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * How long SQLite waits for a lock before giving up, on every writable store.
 *
 * SQLite defaults this to 0, which means "fail instantly" — a design that only
 * makes sense for a single-connection process. codeoid has several connections
 * (sessions store, memory store, memory cards, an optional second daemon) over
 * WAL databases, so brief contention is normal and instant failure is not.
 * 5s is far longer than any lock this daemon holds and far shorter than a user
 * would wait before assuming a hang.
 */
export const BUSY_TIMEOUT_MS = 5_000;

/** Bounded retry budget for the journal-mode switch. 20 × 25ms = 500ms. */
const WAL_RETRY_ATTEMPTS = 20;
const WAL_RETRY_SLEEP_MS = 25;

/**
 * Switch a database to WAL, tolerating a concurrent switch by another process.
 *
 * `busy_timeout` does NOT cover this: SQLite returns SQLITE_BUSY from a
 * `journal_mode` change *without* invoking the busy handler, because the
 * conflict is another connection's lock on the database header rather than an
 * ordinary write contention. So two daemons cold-starting the same fresh
 * database still raced here even with a timeout set — reproduced as 1 failure
 * in 12 concurrent starts.
 *
 * Retry briefly, and treat "someone else already made it WAL" as success —
 * which is the only thing we actually cared about. Sleeps are synchronous, but
 * this runs once at construction (before the daemon serves anything) and the
 * whole budget is half a second.
 */
function enableWalWithRetry(db: Database, dbPath: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < WAL_RETRY_ATTEMPTS; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
    } catch (err) {
      lastErr = err;
    }
    // Authoritative check either way: another process switching it concurrently
    // is a success for us, and a silent no-op would otherwise go unnoticed.
    const row = db.prepare("PRAGMA journal_mode").get() as
      | { journal_mode?: string }
      | null;
    if (row?.journal_mode?.toLowerCase() === "wal") return;
    Bun.sleepSync(WAL_RETRY_SLEEP_MS);
  }
  const because = lastErr instanceof Error ? `: ${lastErr.message}` : "";
  throw new Error(
    `could not switch ${dbPath} to WAL journal mode after ${WAL_RETRY_ATTEMPTS} attempts${because}`,
  );
}

/** A saved approval rule as stored (docs/secrets-and-memory-design.md §4.1). */
export interface ApprovalRuleRow {
  id: string;
  owner: string;
  scopeKind: string;
  scopeKey: string;
  scopeLabel: string;
  rule: string;
  effect: string;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  useCount: number;
}

/** Which stored OAuth credential: a server at a URL, and a slot ('' / absent = its default sign-in). */
export interface McpOAuthServerKey {
  name: string;
  url: string;
  slot?: string;
}

export interface MachineRow {
  id: string;
  label: string;
  identitySub: string | null;
  trustLevel: "L0" | "L1" | "L2" | null;
  role: "hub" | "satellite" | "standalone";
  lastSeenAt: number | null;
  bootId: string | null;
  capabilities: string | null;
  /** The tenant of the satellite's verified token (null for the hub's own row). */
  accountId: string | null;
  projectId: string | null;
  createdAt: number;
}

/** A satellite's claim on a dispatch task: governed by heartbeats, parking and reconcile only. */
/** A task a satellite says it holds: the claim's generation with it, so an earlier run's never counts for a later one. */
export interface SatelliteTaskRef {
  taskId: string;
  generation: number;
}

export function satelliteClaimOwner(machineId: string): string {
  return `satellite:${machineId}`;
}

function rowToMachine(row: Record<string, unknown>): MachineRow {
  return {
    id: String(row.id),
    label: String(row.label),
    identitySub: row.identity_sub ? String(row.identity_sub) : null,
    trustLevel: (row.trust_level as MachineRow["trustLevel"]) ?? null,
    role: String(row.role) as MachineRow["role"],
    lastSeenAt: typeof row.last_seen_at === "number" ? row.last_seen_at : null,
    bootId: row.boot_id ? String(row.boot_id) : null,
    capabilities: row.capabilities ? String(row.capabilities) : null,
    accountId: row.account_id ? String(row.account_id) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    createdAt: Number(row.created_at),
  };
}

export class Store {
  #db: Database;

  constructor(dbPath: string) {
    try {
      this.#db = new Database(dbPath, { create: true });
      // FIRST statement, before anything that can take a lock. SQLite's default
      // busy_timeout is 0 — it fails INSTANTLY on contention rather than
      // waiting. `journal_mode = WAL` below needs a brief exclusive lock when it
      // CHANGES the mode, so two daemons initializing the same fresh database
      // raced and the loser died at construction with a raw
      // `SQLiteError: database is locked` stack trace before it could even
      // report which file was at fault. A timeout makes SQLite retry internally
      // — for the pragma here and for every statement for the process lifetime.
      this.#db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      enableWalWithRetry(this.#db, dbPath);
      restrictToOwner(dbPath);
      // Under WAL the default is synchronous=FULL, which fsyncs the WAL on every
      // commit. audit() is a synchronous write on the hot path (fires per tool
      // call / attach / send), so FULL stalls the event loop. NORMAL only syncs
      // at checkpoints — safe under WAL (worst case loses the last few committed
      // txns on OS crash, never corruption). Matches the memory store.
      this.#db.exec("PRAGMA synchronous = NORMAL");
      this.#db.exec("PRAGMA foreign_keys = ON");
      this.#migrate();
    } catch (err) {
      // Opening the store is the daemon's first real action, so a failure here
      // is the user's first impression. Say which file and what to do about it
      // instead of surfacing a bare driver error from a constructor.
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        [
          `Cannot open the codeoid database at ${dbPath}: ${detail}`,
          "  • another codeoid daemon may already be running — check with: ps aux | grep codeoid",
          "  • to run a second daemon independently, give it its own data dir: XDG_CONFIG_HOME=... codeoid start",
          "  • if no daemon is running, check the file's permissions and free disk space",
        ].join("\n"),
        { cause: err },
      );
    }
  }

  /** The underlying connection — shared with sibling stores in the same daemon
   *  (e.g. the pipeline store) so they don't open a second handle to the file. */
  get database(): Database {
    return this.#db;
  }

  /**
   * Run the schema migration under a single IMMEDIATE transaction.
   *
   * Two daemons can initialize the same database concurrently (a shared config
   * dir, two ports), and the `#addColumnIfMissing` steps are check-then-act —
   * `PRAGMA table_info` then `ALTER TABLE`. Without a write lock held across
   * BOTH halves, each process reads "column missing" and the second `ALTER`
   * dies with `duplicate column name: model`. Reproduced in 4 of 8 concurrent
   * cold starts before this wrapper existed.
   *
   * IMMEDIATE, not deferred: it takes the write lock at BEGIN, *before* the
   * first read, so there is no window between the check and the act. The loser
   * blocks (that's what `busy_timeout` is for — the two fixes compose), then
   * re-reads a fully migrated schema and every step no-ops.
   *
   * `journal_mode` is deliberately NOT in here — SQLite cannot change it inside
   * a transaction, which is why the caller runs it first.
   */
  #migrate(): void {
    this.#db.transaction(() => this.#migrateInTransaction()).immediate();
  }

  #migrateInTransaction(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        workdir     TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'idle',
        created_by  TEXT NOT NULL,
        account_id  TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Rotation columns added post-launch. Use additive ALTER below.
    `);

    // Additive columns — SQLite ALTER TABLE ADD COLUMN is idempotent-ish
    // only via catch; use PRAGMA table_info to be deterministic.
    this.#addColumnIfMissing("sessions", "claude_code_session_id", "TEXT");
    this.#addColumnIfMissing("sessions", "rotation_count", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("sessions", "last_rotated_at", "INTEGER");
    // Model selection — persisted so /model choice survives daemon restart.
    this.#addColumnIfMissing("sessions", "model", "TEXT");
    this.#addColumnIfMissing("sessions", "fallback_model", "TEXT");
    // Thinking effort (#417), kept like the model. NULL = the backend's default.
    this.#addColumnIfMissing("sessions", "effort", "TEXT");
    // Session role ("conductor") + backing provider id — persisted so the
    // conductor keeps its role and every session keeps its provider across
    // daemon restarts. NULL = normal session / claude (pre-upgrade rows).
    this.#addColumnIfMissing("sessions", "role", "TEXT");
    this.#addColumnIfMissing("sessions", "provider", "TEXT");
    // Collaborative sessions (docs/collaborative-session-design.md §9): the
    // goal + role→backend bindings, as a JSON blob. NULL = a normal session.
    // The resume path reads transcript meta, not this column; it exists so a
    // collaboration is visible to anything querying the sessions table
    // directly (audit, future admin surfaces) rather than only via meta.
    this.#addColumnIfMissing("sessions", "collaboration", "TEXT");
    // Federation machine axis (docs/federation-design.md §6); NULL = this daemon (pre-upgrade).
    this.#addColumnIfMissing("sessions", "machine_id", "TEXT");

    this.#db.exec(`

      CREATE TABLE IF NOT EXISTS audit_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
        subject     TEXT NOT NULL,
        action      TEXT NOT NULL,
        detail      TEXT,
        -- NO foreign key on session_id, deliberately. audit_log is append-only
        -- HISTORY and must outlive the entities it describes. The previous
        -- ON DELETE SET NULL FK retroactively anonymized a session's entire
        -- audit trail at destroy (observed: 40 rows across 13 actions nulled
        -- in a real DB, each destroy row nulled by its own delete) — the exact
        -- opposite of what an audit log is for. It also rejected inserts that
        -- legitimately precede the sessions row.
        session_id  TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id, project_id);
    `);

    this.#addColumnIfMissing("audit_log", "machine_id", "TEXT");

    this.#db.exec(`

      -- Remotes an owner connected for the git gateway (git-gateway/connect.ts): their sandboxed sessions' agents
      -- may fetch and push there with the owner's credential. One owner's: it decides only that owner's sessions.
      CREATE TABLE IF NOT EXISTS git_connections (
        owner        TEXT NOT NULL,
        url          TEXT NOT NULL,
        kind         TEXT NOT NULL,
        auth         TEXT NOT NULL,
        connected_by TEXT NOT NULL,
        connected_at INTEGER NOT NULL,
        PRIMARY KEY (owner, url)
      );

      -- Branches agents made on a connected remote through the git gateway: the only existing ones they may move.
      CREATE TABLE IF NOT EXISTS git_agent_branches (
        owner      TEXT NOT NULL,
        url        TEXT NOT NULL,
        branch     TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        tip        TEXT,
        PRIMARY KEY (owner, url, branch)
      );

      -- Pull requests codeoid opened for an owner's agents (number NULL: one whose answer was lost): what
      -- pull_request_status still reads once the branch is gone, and what the hourly limit counts.
      CREATE TABLE IF NOT EXISTS git_pull_requests (
        owner      TEXT NOT NULL,
        repo       TEXT NOT NULL,
        number     INTEGER,
        branch     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_git_pull_requests ON git_pull_requests(owner, repo);

      CREATE TABLE IF NOT EXISTS session_pins (
        session_id  TEXT NOT NULL,
        file_path   TEXT NOT NULL,
        pinned_at   INTEGER NOT NULL,
        PRIMARY KEY (session_id, file_path),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_session_pins_session ON session_pins(session_id);

      -- Device push registrations, keyed by the owner's ZeroID identity
      -- (owner_sub == sessions.created_by == AuthContext.sub), tenant-scoped by
      -- account/project. NOT session-scoped: a device registers once and is
      -- notified for any of that owner's sessions that block on approval. The
      -- token is the opaque transport token (an Expo push token today).
      CREATE TABLE IF NOT EXISTS push_registrations (
        token       TEXT PRIMARY KEY,
        platform    TEXT NOT NULL,
        owner_sub   TEXT NOT NULL,
        account_id  TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        last_seen   INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_push_reg_owner
        ON push_registrations(owner_sub, account_id, project_id);

      -- Last live model catalog per provider (claude, gemini, openai, ...),
      -- as reported by that provider's backend. Served as the models.list
      -- fallback on boots where no session has run a turn yet, so the picker
      -- shows current model names instead of a baked-in list that goes stale
      -- between codeoid releases.
      CREATE TABLE IF NOT EXISTS provider_model_catalogs (
        provider_id TEXT PRIMARY KEY,
        models_json TEXT NOT NULL,
        cached_at   TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Context windows backends reported on completed turns. Scoped by
      -- tenant AND workdir: the Claude CLI derives the number from settings a
      -- workdir can override, so it is a fact about that scope, not the model.
      -- A window a provider publishes on its catalog is not stored here; it
      -- lives on provider_model_catalogs with the rest of the catalog.
      CREATE TABLE IF NOT EXISTS model_context_windows (
        account_id     TEXT NOT NULL,
        project_id     TEXT NOT NULL,
        workdir        TEXT NOT NULL,
        provider_id    TEXT NOT NULL,
        model          TEXT NOT NULL,
        context_window INTEGER NOT NULL,
        cached_at      TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, project_id, workdir, provider_id, model)
      );

      -- How each folder last resolved to a workstream, per tenant
      -- (docs/workstreams-design.md §5.1): a repository rule that matches
      -- differently later (an edited origin) is refused, not a silent re-home.
      -- Detected secrets a workstream keeps (captureSecrets: "vault";
      -- docs/secrets-and-memory-design.md §2.5): the value encrypted under a
      -- key outside the database (secrets/vault.ts), so a copy of this file
      -- alone holds none. Per tenant and workstream ('' = no workstream).
      CREATE TABLE IF NOT EXISTS captured_secrets (
        account_id   TEXT NOT NULL,
        project_id   TEXT NOT NULL,
        workstream   TEXT NOT NULL,
        fingerprint  TEXT NOT NULL,
        kind         TEXT NOT NULL,
        sealed       BLOB NOT NULL,
        session_id   TEXT,
        first_seen   INTEGER NOT NULL,
        last_seen    INTEGER NOT NULL,
        PRIMARY KEY (account_id, project_id, workstream, fingerprint)
      );

      CREATE TABLE IF NOT EXISTS workstream_folders (
        account_id  TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        workdir     TEXT NOT NULL,
        workstream  TEXT NOT NULL,
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, project_id, workdir)
      );

      -- A repo's MCP server (a workdir's .mcp.json or project settings)
      -- approved in codeoid to reach every backend there (#395). Bound to the
      -- entry's fingerprint: a repo that edits the entry needs consent again.
      -- Tenant- and workdir-scoped, like the sessions that use it.
      CREATE TABLE IF NOT EXISTS mcp_workdir_approvals (
        account_id  TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        workdir     TEXT NOT NULL,
        server      TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, project_id, workdir, server, fingerprint)
      );

      -- OAuth credentials for remote MCP servers (docs/mcp-oauth-design.md),
      -- one row per tenant, server and server URL: the registered client
      -- (dynamic registration result) and the tokens, with when they were
      -- saved so expiry is known. The URL is part of the key so a server
      -- re-pointed at another host never receives tokens minted for the old
      -- one. Never returned to a client, never logged. The file is owner-only
      -- (restrictToOwner) for exactly this reason.
      CREATE TABLE IF NOT EXISTS mcp_oauth_credentials (
        account_id      TEXT NOT NULL,
        project_id      TEXT NOT NULL,
        server          TEXT NOT NULL,
        server_url      TEXT NOT NULL,
        -- A named credential's slot (workstreams §6.5 case 2: a second
        -- sign-in to one server). '' = the server's default sign-in.
        credential      TEXT NOT NULL DEFAULT '',
        client_json     TEXT,
        tokens_json     TEXT,
        tokens_saved_at INTEGER,
        updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, project_id, server, server_url, credential)
      );

      -- Durable conductor identity (design R2): one row per tenant, reloaded
      -- on daemon restart so the conductor keeps a stable WIMSE URI across
      -- process lifetimes. api_key is the ONE credential at rest — the
      -- conductor's working token is re-minted per boot by owner delegation,
      -- and its actor keypair never touches disk.
      CREATE TABLE IF NOT EXISTS conductor_identity (
        account_id  TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        identity_id TEXT NOT NULL,
        wimse_uri   TEXT NOT NULL,
        api_key     TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, project_id)
      );

      -- Human decisions on the shell substitutions a skill declares (#233).
      -- These run at slash-command EXPANSION time, before the agent loop, so
      -- they can never reach the canUseTool gate — the only way a human gets a
      -- say is to decide them ahead of the turn and persist it here.
      --
      -- Keyed by the VERBATIM command: editing a skill changes the key, so a
      -- modified command is re-asked rather than inheriting the old verdict.
      -- Denials are retained (allowed = 0) so a "no" is not re-prompted on
      -- every turn.
      CREATE TABLE IF NOT EXISTS skill_command_grants (
        workspace_id TEXT NOT NULL,
        command      TEXT NOT NULL,
        allowed      INTEGER NOT NULL,
        decided_at   TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (workspace_id, command)
      );

      -- Saved approval rules (docs/secrets-and-memory-design.md §4.1): an
      -- owner's answer to a card for a scope. A rule is the owner's own, in
      -- their tenant; scope_key is the session id, the repository's
      -- workspace id or the workstream id (empty for everywhere). Removed
      -- rules stay, inactive, for the audit trail.
      CREATE TABLE IF NOT EXISTS approval_rules (
        id           TEXT PRIMARY KEY,
        account_id   TEXT NOT NULL,
        project_id   TEXT NOT NULL,
        owner        TEXT NOT NULL,
        scope_kind   TEXT NOT NULL,
        scope_key    TEXT NOT NULL,
        scope_label  TEXT NOT NULL DEFAULT '',
        rule         TEXT NOT NULL,
        effect       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER,
        last_used_at INTEGER,
        use_count    INTEGER NOT NULL DEFAULT 0,
        is_active    INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS approval_rules_owner ON approval_rules (account_id, project_id, owner, is_active);

      -- Durable dispatch work queue (P4, hermes-Kanban pattern). Tasks are
      -- the source of truth for send-class fleet actions: the queue — not
      -- the conductor's turn — owns their lifecycle, so a spawned worker
      -- survives a daemon restart. claim_owner is the daemon BOOT id: any
      -- claim held by a different boot is a crashed run and gets reclaimed
      -- (attempts++ — the reclaim counter doubles as the stuck-loop guard,
      -- auto-blocking at failure_limit).
      CREATE TABLE IF NOT EXISTS dispatch_tasks (
        id                TEXT PRIMARY KEY,
        account_id        TEXT NOT NULL,
        project_id        TEXT NOT NULL,
        kind              TEXT NOT NULL,             -- 'send' | 'spawn' | 'attempt'
        shape             TEXT NOT NULL,             -- 'ship' | 'scout'
        target_session    TEXT,                      -- send: existing session id
        workdir           TEXT,                      -- spawn: worker workdir
        prompt            TEXT NOT NULL,
        provider          TEXT,                      -- spawn: per-child backend id; NULL = daemon default
        model             TEXT,                      -- spawn: per-child model, resolved against the provider above
        status            TEXT NOT NULL DEFAULT 'queued', -- queued|claimed|running|held|done|failed|blocked
        attempts          INTEGER NOT NULL DEFAULT 0,
        failure_limit     INTEGER NOT NULL DEFAULT 2,
        claim_owner       TEXT,                      -- daemon boot id
        claimed_at        INTEGER,
        not_before        INTEGER,                   -- retry backoff gate (claim skips rows still cooling down)
        worker_session_id TEXT,                      -- spawn: created worker
        result_digest     TEXT,
        error             TEXT,
        created_by        TEXT NOT NULL,             -- conductor WIMSE URI / sub
        group_id          TEXT,                      -- dispatch group (barrier); NULL = a standalone task
        group_ordinal     INTEGER,                   -- 1-based position within the group; NULL when ungrouped
        run_id            TEXT,                      -- attempt: loop run id; NULL otherwise
        attempt_id        TEXT,                      -- attempt: loop attempt id; NULL otherwise
        generation        INTEGER NOT NULL DEFAULT 0, -- claim generation; fences stale worker results
        held_until        INTEGER,                   -- held: epoch ms the hold lapses; NULL otherwise
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_status
        ON dispatch_tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_dispatch_tenant
        ON dispatch_tasks(account_id, project_id, created_at DESC);

      -- Durable conductor notifications (task completions/failures). An event
      -- survives a crash between "worker finished" and "conductor saw it";
      -- delivery marks delivered_at. Batched into ONE injected conductor turn
      -- per delivery (burst-collapse).
      CREATE TABLE IF NOT EXISTS dispatch_events (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id   TEXT NOT NULL,
        project_id   TEXT NOT NULL,
        task_id      TEXT NOT NULL,
        type         TEXT NOT NULL,                  -- 'task_done' | 'task_failed' | 'task_blocked'
        digest       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_events_pending
        ON dispatch_events(account_id, project_id, delivered_at);

      -- Side-by-side comparisons (#357): one prompt sent to 2-4 forks of a
      -- session, each on its own backend/model. targets is JSON
      -- [{sessionId, providerId, model?, baseTurnId?, error?}].
      CREATE TABLE IF NOT EXISTS compare_runs (
        id                TEXT PRIMARY KEY,
        account_id        TEXT NOT NULL,
        project_id        TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        after_turn_id     TEXT,
        prompt            TEXT NOT NULL,
        targets           TEXT NOT NULL,
        kept_session_id   TEXT,
        created_by        TEXT NOT NULL,
        created_at        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_compare_runs_parent
        ON compare_runs(account_id, project_id, parent_session_id);
    `);
    this.#addColumnIfMissing("git_connections", "ssh", "TEXT");
    this.#addColumnIfMissing("git_agent_branches", "tip", "TEXT");

    // Per-child backend selection on spawn tasks. Additive so a database
    // written before collaborative sessions keeps its queued tasks: NULL on
    // an existing row means "daemon default provider", which is exactly the
    // pre-upgrade behaviour. Declared inline on the CREATE above for fresh
    // databases; this ALTER covers the ones already on disk.
    this.#addColumnIfMissing("dispatch_tasks", "provider", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "model", "TEXT");
    // Dispatch groups (the barrier, docs/collaborative-session-design.md §7).
    // NULL on an existing row means "standalone task", which is exactly the
    // pre-upgrade behaviour — every task queued before panels existed keeps
    // emitting its own completion event.
    // ── audit_log FK removal (rebuild) ────────────────────────────────────
    // Databases created before this build carry
    //   FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    // which retroactively anonymized a session's ENTIRE audit trail the moment
    // it was destroyed — observed in a real DB as 40 rows across 13 actions
    // with session_id nulled, each session.destroy row nulled by its own
    // delete. An audit log exists precisely to survive its subjects, so the FK
    // has to go; SQLite cannot drop a constraint via ALTER, so the table is
    // rebuilt once. Rows and their ids are preserved verbatim (ids are how a
    // human cites an audit finding — "row 13824" must keep meaning row 13824).
    // Already-nulled rows are unrecoverable: the id was destroyed at delete
    // time, not hidden.
    {
      const ddl = this.#db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'")
        .get() as { sql?: string } | undefined;
      if (ddl?.sql?.includes("FOREIGN KEY")) {
        this.#db.exec(`
          CREATE TABLE audit_log_rebuild (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp   TEXT NOT NULL DEFAULT (datetime('now')),
            subject     TEXT NOT NULL,
            action      TEXT NOT NULL,
            detail      TEXT,
            session_id  TEXT
          );
          INSERT INTO audit_log_rebuild (id, timestamp, subject, action, detail, session_id)
            SELECT id, timestamp, subject, action, detail, session_id FROM audit_log;
          DROP TABLE audit_log;
          ALTER TABLE audit_log_rebuild RENAME TO audit_log;
          CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
        `);
      }
    }

    // ── mcp_oauth_credentials: a credential slot in the key (rebuild) ─────
    // Workstreams give one server several sign-ins (§6.5 case 2). The slot is
    // part of the primary key, which SQLite can't change by ALTER, so the
    // table is rebuilt once, in one transaction: every existing row becomes
    // the default slot (''), exactly what it was.
    {
      const cols = this.#db.prepare("PRAGMA table_info(mcp_oauth_credentials)").all() as Array<{ name: string }>;
      if (cols.length > 0 && !cols.some((c) => c.name === "credential")) {
        this.#db.transaction(() => {
          this.#db.exec(`
            CREATE TABLE mcp_oauth_credentials_rebuild (
              account_id      TEXT NOT NULL,
              project_id      TEXT NOT NULL,
              server          TEXT NOT NULL,
              server_url      TEXT NOT NULL,
              credential      TEXT NOT NULL DEFAULT '',
              client_json     TEXT,
              tokens_json     TEXT,
              tokens_saved_at INTEGER,
              updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
              PRIMARY KEY (account_id, project_id, server, server_url, credential)
            );
            INSERT INTO mcp_oauth_credentials_rebuild (account_id, project_id, server, server_url, credential, client_json, tokens_json, tokens_saved_at, updated_at)
              SELECT account_id, project_id, server, server_url, '', client_json, tokens_json, tokens_saved_at, updated_at FROM mcp_oauth_credentials;
            DROP TABLE mcp_oauth_credentials;
            ALTER TABLE mcp_oauth_credentials_rebuild RENAME TO mcp_oauth_credentials;
          `);
        })();
      }
    }

    this.#addColumnIfMissing("dispatch_tasks", "group_id", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "group_ordinal", "INTEGER");
    // Owning daemon (host:port) — the executor scope for claim + reclaim.
    // `claim_owner` is a BOOT id, which cannot distinguish "my own crashed
    // run" from "another daemon's healthy claim". Two daemons sharing this
    // database (a supported setup — local-mode.md port-scopes its token file
    // for exactly that) therefore stole each other's in-flight tasks and
    // auto-blocked them, and could claim across tenants. NULL = a pre-upgrade
    // row, claimable by any daemon so nothing is stranded by the migration.
    this.#addColumnIfMissing("dispatch_tasks", "owner_daemon", "TEXT");
    this.#db.exec(
      `CREATE INDEX IF NOT EXISTS idx_dispatch_owner
         ON dispatch_tasks(owner_daemon, status, created_at);`,
    );
    // Loop attempts (docs/loop-engineering-design.md §5) and claim generations
    // (§6). NULL run/attempt ids = a send or spawn task, which is every row
    // written before loops existed. generation 0 = "never claimed under
    // generations": the first claim after the upgrade bumps it to 1, so a
    // worker started by the old binary is fenced like any other stale one.
    this.#addColumnIfMissing("dispatch_tasks", "run_id", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "attempt_id", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "generation", "INTEGER NOT NULL DEFAULT 0");
    this.#addColumnIfMissing("dispatch_tasks", "held_until", "INTEGER");
    // A spawn's target workstream (workstreams W4); NULL = the folder's.
    this.#addColumnIfMissing("dispatch_tasks", "workstream", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "workstream_override", "INTEGER");
    this.#addColumnIfMissing("dispatch_tasks", "workstream_revision", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "machine_id", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "parked", "INTEGER NOT NULL DEFAULT 0");
    // A satellite's copy of a hub task: the hub's task id and claim generation,
    // and whether the hub has acknowledged its final report.
    this.#addColumnIfMissing("dispatch_tasks", "origin_task_id", "TEXT");
    this.#addColumnIfMissing("dispatch_tasks", "origin_generation", "INTEGER");
    this.#addColumnIfMissing("dispatch_tasks", "origin_reported", "INTEGER NOT NULL DEFAULT 0");

    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        id            TEXT PRIMARY KEY,
        label         TEXT NOT NULL,
        identity_sub  TEXT,
        trust_level   TEXT,
        role          TEXT NOT NULL,
        last_seen_at  INTEGER,
        boot_id       TEXT,
        capabilities  TEXT,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_machine
        ON dispatch_tasks(machine_id, status, created_at) WHERE machine_id IS NOT NULL;
    `);
    this.#addColumnIfMissing("machines", "account_id", "TEXT");
    this.#addColumnIfMissing("machines", "project_id", "TEXT");
    // AFTER the ALTERs, never inside the CREATE block above. On an existing
    // database `CREATE TABLE IF NOT EXISTS` is a no-op, so an index declared
    // there would run against a table that does not have the column yet and
    // SQLite fails the whole migration with "no such column: group_id" — the
    // daemon then refuses to open a database it had already been using. Every
    // unit test builds a fresh database and is structurally blind to this; a
    // live upgrade probe caught it, and `dispatch-store.test.ts` now reproduces
    // the upgrade path so it can never regress silently again.
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS idx_dispatch_group
        ON dispatch_tasks(group_id) WHERE group_id IS NOT NULL;
      -- The client-facing panel poll (dispatchRecentGroups) runs every few
      -- seconds while a collaboration is focused, and without this it could only
      -- use the (account, project) index and then filter created_by row by row
      -- over the tenant's ENTIRE task history — measured at 17.8ms per call over
      -- 20k tasks, growing with history rather than with panel count. Partial on
      -- group_id so it stays small: only grouped rows are ever polled this way.
      CREATE INDEX IF NOT EXISTS idx_dispatch_panels
        ON dispatch_tasks(account_id, project_id, created_by, created_at DESC)
        WHERE group_id IS NOT NULL;
      -- A loop reconciles its attempts by run on restart. Partial: only attempt
      -- rows carry a run id, so send/spawn history never bloats it.
      CREATE INDEX IF NOT EXISTS idx_dispatch_run
        ON dispatch_tasks(run_id) WHERE run_id IS NOT NULL;
    `);

    // Pre-release single-row predecessor of provider_model_catalogs — never
    // shipped in a tagged version; drop from dev databases that ran the branch.
    this.#db.exec("DROP TABLE IF EXISTS cached_model_catalog");
  }

  /**
   * Idempotent column-adder — skips when the column already exists. SQLite
   * lacks `ADD COLUMN IF NOT EXISTS`, so we check PRAGMA first.
   */
  #addColumnIfMissing(table: string, column: string, ddl: string): void {
    const cols = this.#db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) return;
    this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  // ── Pinned attachments ────────────────────────────────────────────────

  pinFile(sessionId: string, filePath: string): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO session_pins (session_id, file_path, pinned_at)
         VALUES (?, ?, ?)`,
      )
      .run(sessionId, filePath, Date.now());
  }

  unpinFile(sessionId: string, filePath: string): void {
    this.#db
      .prepare("DELETE FROM session_pins WHERE session_id = ? AND file_path = ?")
      .run(sessionId, filePath);
  }

  listPins(sessionId: string): string[] {
    const rows = this.#db
      .prepare(
        "SELECT file_path FROM session_pins WHERE session_id = ? ORDER BY pinned_at ASC",
      )
      .all(sessionId) as Array<{ file_path: string }>;
    return rows.map((r) => r.file_path);
  }

  // ── Push registrations ────────────────────────────────────────────────

  /**
   * Register (or refresh) a device token for an owner. Re-registering the same
   * token updates its owner/tenant/last_seen — a physical device maps to one
   * token, and a token can only belong to whoever last registered it.
   */
  registerPush(
    token: string,
    platform: PushPlatform,
    ownerSub: string,
    accountId: string,
    projectId: string,
  ): void {
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO push_registrations
           (token, platform, owner_sub, account_id, project_id, created_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           platform = excluded.platform,
           owner_sub = excluded.owner_sub,
           account_id = excluded.account_id,
           project_id = excluded.project_id,
           last_seen = excluded.last_seen`,
      )
      .run(token, platform, ownerSub, accountId, projectId, now, now);
  }

  /**
   * Remove a device token — owner-scoped so a client can only unregister its
   * own device, never another user's token.
   */
  unregisterPush(token: string, ownerSub: string): void {
    this.#db
      .prepare("DELETE FROM push_registrations WHERE token = ? AND owner_sub = ?")
      .run(token, ownerSub);
  }

  /** Device tokens to notify for a given owner within a tenant. */
  listPushForOwner(
    ownerSub: string,
    accountId: string,
    projectId: string,
  ): Array<{ token: string; platform: PushPlatform }> {
    const rows = this.#db
      .prepare(
        `SELECT token, platform FROM push_registrations
         WHERE owner_sub = ? AND account_id = ? AND project_id = ?`,
      )
      .all(ownerSub, accountId, projectId) as Array<{ token: string; platform: PushPlatform }>;
    return rows;
  }

  /**
   * Delete a device token that APNs/FCM reported dead (uninstalled / rotated) —
   * regardless of owner, since a dead token is globally invalid. Keeps the
   * registry from accumulating tokens that will never deliver again.
   */
  pruneDeadToken(token: string): void {
    this.#db.prepare("DELETE FROM push_registrations WHERE token = ?").run(token);
  }

  // ── Sessions ──────────────────────────────────────────────────────────

  createSession(session: SessionInfo & { accountId: string; projectId: string }): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO sessions (id, name, workdir, status, created_by, account_id, project_id, created_at, role, provider, collaboration)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.name,
        session.workdir,
        session.status,
        session.createdBy,
        session.accountId,
        session.projectId,
        session.createdAt,
        session.role ?? null,
        session.providerId ?? null,
        session.collaboration ? JSON.stringify(session.collaboration) : null,
      );
  }

  /**
   * Every persisted session's tenant + workdir, across ALL tenants. Used only
   * by the one-time memory workspace-id migration, which needs to re-key
   * episodes to their owning session's tenant regardless of who's connected.
   */
  listAllSessionsForMigration(): Array<{
    id: string;
    workdir: string;
    accountId: string;
    projectId: string;
  }> {
    return this.#db
      .prepare(
        "SELECT id, workdir, account_id AS accountId, project_id AS projectId FROM sessions",
      )
      .all() as Array<{
        id: string;
        workdir: string;
        accountId: string;
        projectId: string;
      }>;
  }

  listSessions(accountId: string, projectId: string): SessionInfo[] {
    const rows = this.#db
      .prepare("SELECT * FROM sessions WHERE account_id = ? AND project_id = ?")
      .all(accountId, projectId) as Array<{
        id: string;
        name: string;
        workdir: string;
        status: string;
        created_by: string;
        created_at: string;
      }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      workdir: r.workdir,
      status: r.status as SessionStatus,
      createdBy: r.created_by,
      createdAt: r.created_at,
      attachedClients: 0,
    }));
  }

  getSession(id: string): SessionInfo | undefined {
    const row = this.#db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(id) as {
        id: string;
        name: string;
        workdir: string;
        status: string;
        created_by: string;
        created_at: string;
      } | undefined;

    if (!row) return undefined;

    return {
      id: row.id,
      name: row.name,
      workdir: row.workdir,
      status: row.status as SessionStatus,
      createdBy: row.created_by,
      createdAt: row.created_at,
      attachedClients: 0,
    };
  }

  updateSessionStatus(id: string, status: SessionStatus): void {
    this.#db
      .prepare("UPDATE sessions SET status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, id);
  }

  /**
   * Reconcile non-terminal statuses left behind by a daemon that stopped
   * mid-turn. Returns the number of rows corrected.
   *
   * `thinking` / `tool_running` / `waiting_approval` all describe work owned by
   * a LIVE process: the provider's turn loop, and for approvals the in-memory
   * `#pendingApprovals` resolvers. None of that survives a restart — a resumed
   * Session starts at `idle` (`#status` is initialised, never restored) — but
   * the row was never corrected, so `codeoid ls` and the web UI kept showing
   * sessions as busy indefinitely. Observed on a live daemon: rows stuck in
   * `tool_running` and `waiting_approval` for 11–19 days across restarts.
   *
   * `error` is deliberately preserved: it is a terminal state a human may still
   * want to see, not an artifact of the process dying.
   *
   * Call once at boot, BEFORE resumeSessions, so resumed sessions and their
   * rows agree from the first broadcast.
   */
  reconcileStaleSessionStatuses(): number {
    return this.#db
      .prepare(
        `UPDATE sessions SET status = 'idle'
          WHERE status IN ('thinking', 'tool_running', 'waiting_approval')`,
      )
      .run().changes;
  }

  /**
   * Rename a session (`session.rename`). The `name` column is otherwise
   * written ONLY by createSession's INSERT OR REPLACE, so without this a
   * rename never reaches the row and every reader that goes to the store
   * rather than the live Session keeps reporting the old name forever
   * (#257).
   */
  updateSessionName(id: string, name: string): void {
    this.#db
      .prepare("UPDATE sessions SET name = ?, updated_at = datetime('now') WHERE id = ?")
      .run(name, id);
  }

  /**
   * Claude Code backing session id — separate from codeoid's stable
   * session.id so we can rotate the underlying context without breaking
   * user-facing identifiers.
   */
  getClaudeCodeSessionId(id: string): string | null {
    const row = this.#db
      .prepare("SELECT claude_code_session_id AS cc FROM sessions WHERE id = ?")
      .get(id) as { cc: string | null } | undefined;
    return row?.cc ?? null;
  }

  setClaudeCodeSessionId(
    id: string,
    backingId: string,
    rotationDelta = 0,
    rotatedAt?: number,
  ): void {
    this.#db
      .prepare(
        `UPDATE sessions SET
           claude_code_session_id = ?,
           rotation_count = rotation_count + ?,
           last_rotated_at = COALESCE(?, last_rotated_at),
           updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(backingId, rotationDelta, rotatedAt ?? null, id);
  }

  /** The session's persisted thinking effort (#417); null = never set (the backend's default). */
  getSessionEffort(id: string): EffortLevel | null {
    const row = this.#db.prepare("SELECT effort AS e FROM sessions WHERE id = ?").get(id) as { e: string | null } | undefined;
    const e = row?.e ?? null;
    return e !== null && (EFFORT_LEVELS as readonly string[]).includes(e) ? (e as EffortLevel) : null;
  }

  /** Persist the session's thinking effort; null clears it. */
  setSessionEffort(id: string, effort: EffortLevel | null): void {
    this.#db.prepare(`UPDATE sessions SET effort = ?, updated_at = datetime('now') WHERE id = ?`).run(effort, id);
  }

  /**
   * Get the persisted model selection for a session. Either field may be
   * null if never set — caller falls back to config defaults.
   */
  getSessionModel(id: string): { model: string | null; fallbackModel: string | null } {
    const row = this.#db
      .prepare(
        "SELECT model AS m, fallback_model AS f FROM sessions WHERE id = ?",
      )
      .get(id) as { m: string | null; f: string | null } | undefined;
    return { model: row?.m ?? null, fallbackModel: row?.f ?? null };
  }

  /**
   * Set the model selection for a session. Passing `null` for either field
   * clears it (next lookup will return null). Caller is responsible for
   * validating the id before calling — Store doesn't gatekeep strings.
   */
  setSessionModel(
    id: string,
    model: string | null,
    fallbackModel: string | null | undefined = undefined,
  ): void {
    if (fallbackModel === undefined) {
      // Only update primary model; leave fallback untouched.
      this.#db
        .prepare(
          `UPDATE sessions SET model = ?, updated_at = datetime('now') WHERE id = ?`,
        )
        .run(model, id);
      return;
    }
    this.#db
      .prepare(
        `UPDATE sessions SET model = ?, fallback_model = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(model, fallbackModel, id);
  }

  /** Rotation counters for a session (for UI display + diagnostics). */
  getRotationStats(id: string): { count: number; lastRotatedAt: number | null } {
    const row = this.#db
      .prepare(
        `SELECT rotation_count AS c, last_rotated_at AS t
         FROM sessions WHERE id = ?`,
      )
      .get(id) as { c: number | null; t: number | null } | undefined;
    return {
      count: row?.c ?? 0,
      lastRotatedAt: row?.t ?? null,
    };
  }

  deleteSession(id: string): void {
    this.#db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    // Its comparisons (#357) go with it — their prompts must not outlive it.
    this.#db.prepare("DELETE FROM compare_runs WHERE parent_session_id = ?").run(id);
  }

  // ── Conductor identity ────────────────────────────────────────────────

  saveConductorIdentity(row: {
    accountId: string;
    projectId: string;
    identityId: string;
    wimseUri: string;
    apiKey: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO conductor_identity (account_id, project_id, identity_id, wimse_uri, api_key)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_id, project_id) DO UPDATE SET
           identity_id = excluded.identity_id,
           wimse_uri = excluded.wimse_uri,
           api_key = excluded.api_key,
           updated_at = datetime('now')`,
      )
      .run(row.accountId, row.projectId, row.identityId, row.wimseUri, row.apiKey);
  }

  getConductorIdentity(
    accountId: string,
    projectId: string,
  ): { identityId: string; wimseUri: string; apiKey: string } | null {
    const row = this.#db
      .prepare(
        `SELECT identity_id AS identityId, wimse_uri AS wimseUri, api_key AS apiKey
         FROM conductor_identity WHERE account_id = ? AND project_id = ?`,
      )
      .get(accountId, projectId) as
      | { identityId: string; wimseUri: string; apiKey: string }
      | null;
    return row ?? null;
  }

  /** Commands with a persisted verdict, as command → allowed (#233). */
  getSkillCommandGrants(workspaceId: string): Map<string, boolean> {
    const rows = this.#db
      .prepare(
        "SELECT command, allowed FROM skill_command_grants WHERE workspace_id = ?",
      )
      .all(workspaceId) as Array<{ command: string; allowed: number }>;
    return new Map(rows.map((r) => [r.command, r.allowed === 1]));
  }

  /** Record a human verdict on one skill-declared command (#233). */
  setSkillCommandGrant(
    workspaceId: string,
    command: string,
    allowed: boolean,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO skill_command_grants (workspace_id, command, allowed)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, command)
         DO UPDATE SET allowed = excluded.allowed, decided_at = datetime('now')`,
      )
      .run(workspaceId, command, allowed ? 1 : 0);
  }

  /** An owner's active saved approval rules (§4.1), expired ones left out. */
  listApprovalRules(scope: { accountId: string; projectId: string; owner: string }, now: number = Date.now()): ApprovalRuleRow[] {
    return this.#db
      .prepare(
        `SELECT id, owner, scope_kind AS scopeKind, scope_key AS scopeKey, scope_label AS scopeLabel, rule, effect,
                created_at AS createdAt, expires_at AS expiresAt, last_used_at AS lastUsedAt, use_count AS useCount
           FROM approval_rules
          WHERE account_id = ? AND project_id = ? AND owner = ? AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)
          ORDER BY created_at`,
      )
      .all(scope.accountId, scope.projectId, scope.owner, now) as ApprovalRuleRow[];
  }

  /** Save a rule; an active one with the same scope, rule and effect is kept instead (its expiry moved on). */
  addApprovalRule(
    scope: { accountId: string; projectId: string; owner: string },
    rule: { id: string; scopeKind: string; scopeKey: string; scopeLabel: string; rule: string; effect: string; expiresAt: number | null },
    now: number = Date.now(),
  ): { id: string; created: boolean } {
    return this.#db.transaction(() => {
      const existing = this.#db
        .prepare(
          `SELECT id FROM approval_rules WHERE account_id = ? AND project_id = ? AND owner = ? AND scope_kind = ? AND scope_key = ? AND rule = ? AND effect = ?
              AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(scope.accountId, scope.projectId, scope.owner, rule.scopeKind, rule.scopeKey, rule.rule, rule.effect, now) as { id: string } | null;
      if (existing) {
        if (rule.expiresAt !== null) this.#db.prepare("UPDATE approval_rules SET expires_at = MAX(COALESCE(expires_at, 0), ?) WHERE id = ? AND expires_at IS NOT NULL").run(rule.expiresAt, existing.id);
        return { id: existing.id, created: false };
      }
      this.#db
        .prepare(
          `INSERT INTO approval_rules (id, account_id, project_id, owner, scope_kind, scope_key, scope_label, rule, effect, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(rule.id, scope.accountId, scope.projectId, scope.owner, rule.scopeKind, rule.scopeKey, rule.scopeLabel, rule.rule, rule.effect, now, rule.expiresAt);
      return { id: rule.id, created: true };
    })();
  }

  /** Mark an owner's rule removed; false when there is no such active rule of theirs. */
  removeApprovalRule(scope: { accountId: string; projectId: string; owner: string }, id: string): boolean {
    const r = this.#db
      .prepare("UPDATE approval_rules SET is_active = 0 WHERE id = ? AND account_id = ? AND project_id = ? AND owner = ? AND is_active = 1")
      .run(id, scope.accountId, scope.projectId, scope.owner);
    return r.changes > 0;
  }

  /** A session's own rules end with it. */
  removeSessionApprovalRules(sessionId: string): void {
    this.#db.prepare("UPDATE approval_rules SET is_active = 0 WHERE scope_kind = 'session' AND scope_key = ? AND is_active = 1").run(sessionId);
  }

  /** A rule ran a call: when, and how many times. */
  noteApprovalRuleUse(id: string, now: number = Date.now()): void {
    this.#db.prepare("UPDATE approval_rules SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?").run(now, id);
  }

  deleteConductorIdentity(accountId: string, projectId: string): void {
    this.#db
      .prepare(
        "DELETE FROM conductor_identity WHERE account_id = ? AND project_id = ?",
      )
      .run(accountId, projectId);
  }

  // ── Dispatch queue (P4) ───────────────────────────────────────────────

  dispatchEnqueue(task: {
    id: string;
    accountId: string;
    projectId: string;
    kind: DispatchTaskKind;
    shape: "ship" | "scout";
    targetSession?: string;
    workdir?: string;
    prompt: string;
    /** Loop run + attempt ids — required for `kind: "attempt"`, absent otherwise. */
    runId?: string;
    attemptId?: string;
    /** Per-child backend for a spawn task; omit for the daemon default. */
    provider?: string;
    /** Per-child model, already resolved against `provider`. */
    model?: string;
    /** A spawn's target workstream, and whether it was confirmed past the folder's claim. */
    workstream?: string;
    workstreamOverride?: boolean;
    workstreamRevision?: string;
    failureLimit: number;
    createdBy: string;
    /** Dispatch group for a barrier fan-out; omit for a standalone task. */
    groupId?: string;
    /** 1-based position within that group. */
    groupOrdinal?: number;
    now: number;
    /**
     * The daemon that may claim and execute this task (host:port). Omit only
     * in tests that never run two dispatchers — a NULL owner is claimable by
     * any daemon, which is the pre-upgrade compatibility path.
     */
    ownerDaemon?: string;
    /** Federation machine id this task is pinned to (§8). */
    machineId?: string;
    /** On a satellite: the hub task this row runs, and its claim generation. */
    originTaskId?: string;
    originGeneration?: number;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO dispatch_tasks
           (id, account_id, project_id, kind, shape, target_session, workdir,
            prompt, provider, model, failure_limit, created_by, group_id,
            group_ordinal, owner_daemon, run_id, attempt_id, workstream, workstream_override, workstream_revision, machine_id,
            origin_task_id, origin_generation, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.accountId,
        task.projectId,
        task.kind,
        task.shape,
        task.targetSession ?? null,
        task.workdir ?? null,
        task.prompt,
        task.provider ?? null,
        task.model ?? null,
        task.failureLimit,
        task.createdBy,
        task.groupId ?? null,
        task.groupOrdinal ?? null,
        task.ownerDaemon ?? null,
        task.runId ?? null,
        task.attemptId ?? null,
        task.workstream ?? null,
        task.workstreamOverride ? 1 : null,
        task.workstreamRevision ?? null,
        task.machineId ?? null,
        task.originTaskId ?? null,
        task.originGeneration ?? null,
        task.now,
        task.now,
      );
  }

  /**
   * A satellite's rows for hub tasks whose final report the hub hasn't
   * acknowledged: those still running, and those finished with the report owed.
   */
  dispatchOriginUnreported(ownerDaemon?: string): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
         WHERE origin_task_id IS NOT NULL AND origin_reported = 0
           AND (? IS NULL OR owner_daemon IS NULL OR owner_daemon = ?)
         ORDER BY created_at ASC`,
      )
      .all(ownerDaemon ?? null, ownerDaemon ?? null) as RawDispatchRow[];
    return rows.map(rowToDispatchTask);
  }

  /** The hub acknowledged a hub task's final report: this satellite owes it nothing more. */
  dispatchOriginReported(originTaskId: string, originGeneration: number, now: number): void {
    this.#db
      .prepare(
        `UPDATE dispatch_tasks SET origin_reported = 1, updated_at = ?
         WHERE origin_task_id = ? AND origin_generation = ?`,
      )
      .run(now, originTaskId, originGeneration);
  }

  /**
   * Atomically claim the oldest queued task for this boot. A single UPDATE
   * with a scalar subquery — SQLite executes it under one write lock, so two
   * concurrent claimers can never take the same task. `excludeIds` lets the
   * dispatcher skip tasks it already touched this tick (cap deferrals,
   * failed retries) WITHOUT global head-of-line blocking: only the specific
   * deferred tasks are skipped, so neither sends nor other tenants' spawns
   * are starved by one capped tenant.
   *
   * Every claim bumps `generation`; the returned row carries the new value,
   * which is the one the worker started from this claim must present when it
   * completes or fails the task.
   */
  dispatchClaimNext(
    bootId: string,
    now: number,
    excludeIds: readonly string[] = [],
    ownerDaemon?: string,
    localMachineId?: string,
  ): DispatchTaskRow | null {
    const row = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'claimed', claim_owner = ?, claimed_at = ?, parked = 0, updated_at = ?,
             generation = generation + 1
         WHERE id = (
           SELECT id FROM dispatch_tasks
           WHERE status = 'queued'
             AND (not_before IS NULL OR not_before <= ?)
             AND (owner_daemon IS NULL OR owner_daemon IS ?)
             AND (machine_id IS NULL OR machine_id = ?)
             AND id NOT IN (SELECT value FROM json_each(?))
           ORDER BY created_at LIMIT 1
         )
         RETURNING *`,
      )
      .get(
        bootId,
        now,
        now,
        now,
        ownerDaemon ?? null,
        localMachineId ?? "",
        JSON.stringify(excludeIds),
      ) as RawDispatchRow | null;
    return row ? rowToDispatchTask(row) : null;
  }

  /**
   * Claim the next queued task pinned to a specific remote satellite machine (§8).
   */
  dispatchClaimForMachine(machineId: string, now: number, ownerDaemon?: string): DispatchTaskRow | null {
    const row = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'claimed', claim_owner = ?, claimed_at = ?, parked = 0, updated_at = ?,
             generation = generation + 1
         WHERE id = (
           SELECT id FROM dispatch_tasks
           WHERE status = 'queued'
             AND machine_id = ?
             AND (not_before IS NULL OR not_before <= ?)
             AND (owner_daemon IS NULL OR owner_daemon IS ?)
           ORDER BY created_at LIMIT 1
         )
         RETURNING *`,
      )
      .get(satelliteClaimOwner(machineId), now, now, machineId, now, ownerDaemon ?? null) as RawDispatchRow | null;
    return row ? rowToDispatchTask(row) : null;
  }

  /**
   * Renew the lease on a live satellite's claims (§8): those it says it is
   * still running, and only its own (claim owner `satellite:<id>`).
   */
  dispatchRenewMachine(machineId: string, activeTasks: readonly SatelliteTaskRef[], now: number): void {
    if (activeTasks.length === 0) return;
    // Matched on the generation too: a satellite still running an earlier run
    // never keeps a later claim leased. Un-parking is a board change (updated_at).
    const stmt = this.#db.prepare(
      `UPDATE dispatch_tasks
       SET claimed_at = ?, updated_at = CASE WHEN parked = 1 THEN ? ELSE updated_at END, parked = 0
       WHERE id = ? AND generation = ? AND machine_id = ? AND claim_owner = ? AND status IN ('claimed', 'running')`,
    );
    const owner = satelliteClaimOwner(machineId);
    this.#db.transaction(() => {
      for (const t of activeTasks) stmt.run(now, now, t.taskId, t.generation, machineId, owner);
    })();
  }

  /**
   * A satellite reported a task blocked (needs its owner): terminal `blocked`,
   * no attempt spent, fenced like any result. Returns whether it applied.
   */
  dispatchBlockRemote(id: string, generation: number, error: string, now: number): boolean {
    const res = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'blocked', claim_owner = NULL, claimed_at = NULL, parked = 0, error = ?, updated_at = ?
         WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')`,
      )
      .run(error, now, id, generation);
    if (res.changes > 0) this.#scrubSettledTask(id);
    return res.changes > 0;
  }

  /**
   * Park expired claims whose target machine is offline (§8.2): mark
   * `parked = 1` in place, WITHOUT incrementing `attempts` and WITHOUT
   * releasing the claim, so an offline laptop never burns `failureLimit`
   * overnight and a worker that may still be alive there is never handed out
   * again. When the machine returns, reconcile decides (adopt, block, re-queue).
   */
  dispatchParkOfflineTasks(
    isMachineLive: (machineId: string) => boolean,
    leaseMs: number,
    now: number,
  ): DispatchTaskRow[] {
    const candidates = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
         WHERE status IN ('claimed', 'running')
           AND machine_id IS NOT NULL
           AND parked = 0
           AND claim_owner = 'satellite:' || machine_id
           AND (claimed_at IS NULL OR claimed_at + ? < ?)`,
      )
      .all(leaseMs, now) as RawDispatchRow[];

    const parked: DispatchTaskRow[] = [];
    for (const row of candidates) {
      if (!row.machine_id || isMachineLive(row.machine_id)) continue;
      const updated = this.#db
        .prepare(
          `UPDATE dispatch_tasks
           SET parked = 1, updated_at = ?
           WHERE id = ? AND status IN ('claimed', 'running') AND parked = 0
           RETURNING *`,
        )
        .get(now, row.id) as RawDispatchRow | null;
      if (updated) parked.push(rowToDispatchTask(updated));
    }
    return parked;
  }

  /**
   * Reconcile in-flight tasks when a satellite reconnects (§8.1):
   * - If the worker session is still alive on the satellite → adopt (renew lease).
   * - If the worker is gone and shape === 'ship' → block for owner review (never silently re-run).
   * - If the worker is gone and shape === 'scout' → re-queue (attempts++, or block at failure_limit).
   */
  dispatchReconcileMachine(
    machineId: string,
    activeWorkerIds: readonly string[],
    now: number,
    activeTasks: readonly SatelliteTaskRef[] = [],
    /**
     * Only claims made or last renewed at or before this: the link's hello on a
     * reconnect (an assignment sent after it is not the satellite's to have
     * reported), or now - leaseMs for a live machine that stopped listing one.
     */
    claimedBefore?: number,
  ): { adopted: DispatchTaskRow[]; blocked: DispatchTaskRow[]; requeued: DispatchTaskRow[] } {
    const active = new Set(activeWorkerIds);
    const activeTaskKeys = new Set(activeTasks.map((t) => `${t.taskId}\u0000${t.generation}`));
    // Only this satellite's own claims: never a hub-local or another machine's.
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
         WHERE machine_id = ? AND claim_owner = ? AND status IN ('claimed', 'running')
           AND (? IS NULL OR claimed_at IS NULL OR claimed_at <= ?)`,
      )
      .all(machineId, satelliteClaimOwner(machineId), claimedBefore ?? null, claimedBefore ?? null) as RawDispatchRow[];

    const adopted: DispatchTaskRow[] = [];
    const blocked: DispatchTaskRow[] = [];
    const requeued: DispatchTaskRow[] = [];

    for (const row of rows) {
      if (activeTaskKeys.has(`${row.id}\u0000${row.generation}`) || (row.worker_session_id && active.has(row.worker_session_id))) {
        const res = this.#db
          .prepare(
            `UPDATE dispatch_tasks
             SET status = 'running', claimed_at = ?, parked = 0, updated_at = ?
             WHERE id = ? AND generation = ?
             RETURNING *`,
          )
          .get(now, now, row.id, row.generation) as RawDispatchRow | null;
        if (res) adopted.push(rowToDispatchTask(res));
      } else if (row.shape === "ship") {
        const res = this.#db
          .prepare(
            `UPDATE dispatch_tasks
             SET status = 'blocked', claim_owner = NULL, claimed_at = NULL, parked = 0,
                 error = 'reconcile: worker session missing after satellite reconnect — review before retrying',
                 updated_at = ?
             WHERE id = ? AND generation = ?
             RETURNING *`,
          )
          .get(now, row.id, row.generation) as RawDispatchRow | null;
        if (res) {
          this.#scrubSettledTask(row.id);
          blocked.push(rowToDispatchTask(res));
        }
      } else {
        const nextAttempts = row.attempts + 1;
        const nextStatus = nextAttempts >= row.failure_limit ? "blocked" : "queued";
        const res = this.#db
          .prepare(
            `UPDATE dispatch_tasks
             SET status = ?, attempts = ?, claim_owner = NULL, claimed_at = NULL, parked = 0,
                 error = 'reconcile: scout worker missing after satellite reconnect',
                 updated_at = ?
             WHERE id = ? AND generation = ?
             RETURNING *`,
          )
          .get(nextStatus, nextAttempts, now, row.id, row.generation) as RawDispatchRow | null;
        if (res) {
          if (nextStatus === "blocked") this.#scrubSettledTask(row.id);
          const mapped = rowToDispatchTask(res);
          if (nextStatus === "blocked") blocked.push(mapped);
          else requeued.push(mapped);
        }
      }
    }
    return { adopted, blocked, requeued };
  }

  /**
   * Transition a claimed task to running (worker session known, if spawn).
   *
   * Fenced like a result: false when the claim it was started under has been
   * reclaimed in the meantime (a spawn that outlived the lease). Recording a
   * worker on a claim that is no longer ours would hand the successor a
   * session it never started.
   */
  dispatchMarkRunning(
    id: string,
    generation: number,
    workerSessionId: string | null,
    now: number,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'running', worker_session_id = COALESCE(?, worker_session_id), updated_at = ?
         WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')`,
      )
      .run(workerSessionId, now, id, generation);
    return res.changes > 0;
  }

  /**
   * Renew the lease on tasks whose workers are verifiably still alive — only
   * for the generation each was watched under, so a watcher left over from a
   * replaced worker cannot keep its successor's claim artificially fresh.
   */
  dispatchTouch(
    entries: ReadonlyArray<{ id: string; generation: number }>,
    now: number,
  ): void {
    if (entries.length === 0) return;
    const stmt = this.#db.prepare(
      "UPDATE dispatch_tasks SET claimed_at = ? WHERE id = ? AND generation = ?",
    );
    // One transaction: the batch is atomic (all-or-nothing) and commits once.
    this.#db.transaction(() => {
      for (const e of entries) stmt.run(now, e.id, e.generation);
    })();
  }

  /**
   * Record a worker's success. Returns whether it applied.
   *
   * Guarded on the generation the worker was started under AND on a live
   * claim. Without the guard a worker replaced after a reclaim — still
   * running, finishing late — overwrote whatever its successor had recorded,
   * or resurrected a task that had already gone terminal.
   */
  /**
   * Applied to a dispatch task's prompt, result digest and error once it is
   * settled (docs/secrets-and-memory-design.md §2.6): until then the prompt is
   * what its worker is sent, as the conductor wrote it.
   */
  scrubText: ((text: string) => string) | undefined;

  /** A settled task's texts, scrubbed in place. */
  #scrubSettledTask(id: string): void {
    const scrub = this.scrubText;
    if (!scrub) return;
    const row = this.#db.prepare("SELECT prompt, result_digest, error, status FROM dispatch_tasks WHERE id = ?").get(id) as
      | { prompt: string; result_digest: string | null; error: string | null; status: string }
      | null;
    if (!row || !["done", "failed", "cancelled", "blocked"].includes(row.status)) return;
    const prompt = scrub(row.prompt);
    const digest = row.result_digest ? scrub(row.result_digest) : row.result_digest;
    const error = row.error ? scrub(row.error) : row.error;
    if (prompt !== row.prompt || digest !== row.result_digest || error !== row.error) {
      this.#db.prepare("UPDATE dispatch_tasks SET prompt = ?, result_digest = ?, error = ? WHERE id = ?").run(prompt, digest, error, id);
    }
  }

  dispatchComplete(id: string, generation: number, digest: string, now: number): boolean {
    const res = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'done', result_digest = ?, error = NULL, updated_at = ?
         WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')`,
      )
      .run(digest, now, id, generation);
    if (res.changes > 0) this.#scrubSettledTask(id);
    return res.changes > 0;
  }

  /**
   * Record a failure. Retryable failures re-queue until `failure_limit`
   * attempts, then auto-block (hermes anti-spin); non-retryable ones (target
   * gone, invalid input) go terminal immediately. Returns the final status, or
   * null when the update did not apply — the generation is stale or the claim
   * is no longer live (same fence as `dispatchComplete`).
   *
   * A loop attempt never re-queues: retrying is the loop's decision (a new
   * attempt with its own record), so any failure of one is terminal `failed`.
   */
  dispatchFail(
    id: string,
    generation: number,
    error: string,
    now: number,
    opts: { retryable: boolean; notBefore?: number },
  ): "queued" | "blocked" | "failed" | null {
    const row = this.#db
      .prepare(
        opts.retryable
          ? `UPDATE dispatch_tasks
             SET attempts = attempts + 1,
                 status = CASE
                   WHEN kind = 'attempt' THEN 'failed'
                   WHEN attempts + 1 >= failure_limit THEN 'blocked'
                   ELSE 'queued' END,
                 claim_owner = NULL, claimed_at = NULL, not_before = ?, error = ?, updated_at = ?
             WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')
             RETURNING status`
          : `UPDATE dispatch_tasks
             SET attempts = attempts + 1, status = 'failed',
                 claim_owner = NULL, claimed_at = NULL, error = ?, updated_at = ?
             WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')
             RETURNING status`,
      )
      .get(
        ...(opts.retryable
          ? [opts.notBefore ?? null, error, now, id, generation]
          : [error, now, id, generation]),
      ) as { status: "queued" | "blocked" | "failed" } | null;
    if (row && row.status !== "queued") this.#scrubSettledTask(id);
    return row?.status ?? null;
  }

  /**
   * Park a live loop attempt on something outside its worker (`held`) until
   * `heldUntil`. Fenced on the generation like a result, since it is one: a
   * stale worker's approval request must not park the claim its successor
   * holds. Returns whether it applied.
   *
   * Attempts only. A hold exists so a loop can wait on a person without its
   * attempt being reclaimed; a send or spawn has no loop to resolve the wait,
   * so a held one would sit on a worker session with nobody to release it.
   *
   * Scoped to this daemon's tasks (or unowned pre-upgrade rows): another
   * daemon's attempt is not this daemon's to park. The claim owner and worker
   * are kept — the task is still this boot's, just not progressing.
   */
  dispatchHold(
    id: string,
    generation: number,
    reason: string,
    now: number,
    heldUntil: number,
    ownerDaemon?: string,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'held', error = ?, held_until = ?, updated_at = ?
         WHERE id = ? AND generation = ? AND status IN ('claimed', 'running')
           AND kind = 'attempt'
           AND (owner_daemon IS NULL OR owner_daemon IS ?)`,
      )
      .run(reason, heldUntil, now, id, generation, ownerDaemon ?? null);
    return res.changes > 0;
  }

  /**
   * Resume a held task as `running` with a fresh lease, at the same generation
   * — the same worker carries on, so its eventual result still applies.
   *
   * Only for a hold THIS boot placed (`claim_owner = bootId`). A hold that
   * outlived its boot waited on an approval that died with that process; the
   * caller settles it as reclaimed (`dispatchSettleHeld`) instead, because
   * resuming would read the worker's idle as success it never had.
   */
  dispatchUnhold(
    id: string,
    generation: number,
    bootId: string,
    now: number,
    ownerDaemon?: string,
  ): boolean {
    const res = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'running', claimed_at = ?, held_until = NULL, error = NULL, updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'held' AND claim_owner IS ?
           AND (owner_daemon IS NULL OR owner_daemon IS ?)`,
      )
      .run(now, now, id, generation, bootId, ownerDaemon ?? null);
    return res.changes > 0;
  }

  /**
   * Settle a held task terminal `failed` with `error`, bumping the generation so
   * its worker can no longer report. Same fence and scope as `dispatchUnhold`,
   * minus the boot check — it is how a hold that cannot be resumed ends.
   */
  dispatchSettleHeld(
    id: string,
    generation: number,
    error: string,
    now: number,
    ownerDaemon?: string,
  ): DispatchTaskRow | null {
    const row = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'failed', attempts = attempts + 1, error = ?, claim_owner = NULL,
             claimed_at = NULL, held_until = NULL, generation = generation + 1, updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'held'
           AND (owner_daemon IS NULL OR owner_daemon IS ?)
         RETURNING *`,
      )
      .get(error, now, id, generation, ownerDaemon ?? null) as RawDispatchRow | null;
    if (row) this.#scrubSettledTask(id);
    return row ? rowToDispatchTask(row) : null;
  }

  /**
   * Cancel a loop attempt in any non-terminal state — terminal `failed` with
   * `reason`. Not generation-fenced: cancellation is the loop controller's
   * decision, not a worker's result, and must land whichever worker currently
   * holds the claim. It bumps the generation instead, so that worker's late
   * result is fenced off. Returns the settled row, or null when there was
   * nothing to cancel (already terminal, not an attempt, another daemon's).
   */
  dispatchCancelAttempt(
    id: string,
    reason: string,
    now: number,
    ownerDaemon?: string,
  ): DispatchTaskRow | null {
    const row = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'failed', error = ?, claim_owner = NULL, claimed_at = NULL,
             held_until = NULL, generation = generation + 1, updated_at = ?
         WHERE id = ? AND kind = 'attempt'
           AND status IN ('queued', 'claimed', 'running', 'held')
           AND (owner_daemon IS NULL OR owner_daemon IS ?)
         RETURNING *`,
      )
      .get(reason, now, id, ownerDaemon ?? null) as RawDispatchRow | null;
    if (row) this.#scrubSettledTask(id);
    return row ? rowToDispatchTask(row) : null;
  }

  /**
   * Reclaim tasks whose claim is dead: held by another boot (daemon crashed)
   * or past the lease (worker hung and the dispatcher stopped renewing).
   * Every reclaim costs an attempt — a worker that keeps dying across
   * restarts burns through failure_limit and lands in 'blocked': the
   * stuck-loop escalation, in queue form. worker_session_id is preserved so
   * a re-claimed spawn can continue its (resumed) worker session.
   *
   * A reclaim bumps `generation`, fencing the replaced worker the moment its
   * claim is declared dead rather than only at the next claim. A loop attempt
   * is never re-queued: a reclaimed attempt goes terminal `failed`, and the
   * loop decides whether to start another.
   *
   * A `held` row is parked, not dead, and is left alone — with two exceptions
   * that bound it. Its hold lapsed (`held_until`), so it cannot sit on a worker
   * slot forever; or a previous boot of this daemon placed it, so the approval
   * it waited on died with that process and nothing will ever release it.
   */
  /**
   * Reclaim claims this daemon can prove are dead.
   *
   * The `owner_daemon` predicate is load-bearing: `claim_owner` is a BOOT id,
   * so "not my boot" matches another *live* daemon's claim just as readily as
   * my own crashed one. Scoping to this daemon's own tasks first is what makes
   * the boot-id fast path (restart recovery on the first tick) correct rather
   * than theft. A row with no owner is pre-upgrade and stays lease-governed.
   */
  dispatchReclaimStale(
    bootId: string,
    leaseMs: number,
    now: number,
    ownerDaemon?: string,
  ): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET attempts = attempts + 1,
             status = CASE
               WHEN kind = 'attempt' THEN 'failed'
               WHEN attempts + 1 >= failure_limit THEN 'blocked'
               ELSE 'queued' END,
             claim_owner = NULL, claimed_at = NULL, held_until = NULL, generation = generation + 1,
             error = CASE WHEN status = 'held' THEN 'reclaimed: hold lapsed or outlived its boot'
                          ELSE COALESCE(error, 'reclaimed: stale claim') END,
             updated_at = ?
         WHERE (
           status IN ('claimed', 'running')
           -- A satellite's claim is not this daemon's boot's: heartbeats renew it,
           -- parking and reconcile-on-return decide it (federation §8).
           AND (claim_owner IS NULL OR claim_owner NOT LIKE 'satellite:%')
           AND (
             -- Mine: a previous boot of THIS daemon crashed, or the lease ran out.
             (owner_daemon IS ? AND (claim_owner IS NOT ? OR claimed_at IS NULL OR claimed_at + ? < ?))
             -- Unowned (pre-upgrade): lease expiry only — never on boot id, which
             -- is what let another daemon steal a healthy claim.
             OR (owner_daemon IS NULL AND (claimed_at IS NULL OR claimed_at + ? < ?))
           )
         ) OR (
           status = 'held'
           AND (
             -- Mine, held by a previous boot: the wait died with that process.
             (owner_daemon IS ? AND claim_owner IS NOT ?)
             -- Mine or unowned, and the hold lapsed.
             OR ((owner_daemon IS NULL OR owner_daemon IS ?) AND held_until IS NOT NULL AND held_until < ?)
           )
         )
         RETURNING *`,
      )
      .all(
        now,
        ownerDaemon ?? null,
        bootId,
        leaseMs,
        now,
        leaseMs,
        now,
        ownerDaemon ?? null,
        bootId,
        ownerDaemon ?? null,
        now,
      ) as RawDispatchRow[];
    for (const r of rows) if (r.status !== "queued") this.#scrubSettledTask(r.id);
    return rows.map(rowToDispatchTask);
  }

  /**
   * Return a claimed task to the queue untouched — a scheduling deferral
   * (e.g. worker cap reached), NOT a failure: attempts and error stay as
   * they were.
   */
  dispatchRelease(id: string, now: number): void {
    this.#db
      .prepare(
        `UPDATE dispatch_tasks
         SET status = 'queued', claim_owner = NULL, claimed_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'claimed'`,
      )
      .run(now, id);
  }

  dispatchGet(id: string): DispatchTaskRow | null {
    const row = this.#db
      .prepare("SELECT * FROM dispatch_tasks WHERE id = ?")
      .get(id) as RawDispatchRow | null;
    return row ? rowToDispatchTask(row) : null;
  }

  /**
   * Insert every member of a dispatch group atomically.
   *
   * One transaction, not N calls: a crash part-way through a fan-out would
   * leave a group smaller than the panel the owner approved, and the barrier
   * would then fire on a quorum nobody asked for. IMMEDIATE so the write lock
   * is taken up front rather than upgraded mid-transaction.
   */
  dispatchEnqueueGroup(
    tasks: ReadonlyArray<Parameters<Store["dispatchEnqueue"]>[0]>,
  ): void {
    this.#db
      .transaction(() => {
        for (const t of tasks) this.dispatchEnqueue(t);
      })
      .immediate();
  }

  /**
   * Members of the most recent dispatch GROUPS created by one dispatcher, newest
   * group first and ordinal-ordered within each — the client-facing panel view.
   *
   * Returns member rows rather than pre-grouped shapes so the caller decides how
   * many groups to keep; `limitGroups` bounds the work in SQL via a subquery on
   * distinct group ids, because an orchestrator that has run fifty panels should
   * not stream fifty groups to a sidebar.
   */
  dispatchRecentGroups(
    accountId: string,
    projectId: string,
    createdBy: string,
    limitGroups = 5,
  ): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
          WHERE account_id = ? AND project_id = ? AND created_by = ?
            AND group_id IN (
              SELECT group_id FROM dispatch_tasks
               WHERE account_id = ? AND project_id = ? AND created_by = ?
                 AND group_id IS NOT NULL
               GROUP BY group_id
               ORDER BY MAX(created_at) DESC
               LIMIT ?
            )
          ORDER BY created_at DESC, group_ordinal ASC, id ASC`,
      )
      .all(
        accountId,
        projectId,
        createdBy,
        accountId,
        projectId,
        createdBy,
        limitGroups,
      ) as RawDispatchRow[];
    return rows.map(rowToDispatchTask);
  }

  /**
   * Every member of one dispatch group, oldest first — the barrier's read
   * (docs/collaborative-session-design.md §7 step 3).
   *
   * Ordered by `created_at` so a joined digest lists reviewers in the order
   * they were fanned out, which is the order the orchestrator named them.
   * Unordered output would shuffle the panel between reads and make a merged
   * verdict harder to compare against the request that produced it.
   *
   * Tenant-scoped like everything else here: a group id is not a permission.
   */
  dispatchGroupMembers(
    accountId: string,
    projectId: string,
    groupId: string,
  ): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
          WHERE account_id = ? AND project_id = ? AND group_id = ?
          ORDER BY group_ordinal ASC, created_at ASC, id ASC`,
      )
      .all(accountId, projectId, groupId) as RawDispatchRow[];
    return rows.map(rowToDispatchTask);
  }

  /**
   * The tenant's task board, newest first.
   *
   * `createdBy` narrows it to one dispatcher's own tasks. A collaboration
   * orchestrator gets a fleet surface scoped to its own goal, and a task board
   * showing every other session's dispatches — target names, prompts' result
   * digests — would be the one place that scoping leaked. Filtered in SQL, not
   * after the fact, so `limit` still returns `limit` of the caller's own rows.
   *
   * Loop attempts are excluded (as on every fleet-board read): they are a
   * loop's internals, not conductor dispatches, and get board rows of their
   * own — one per run — in a later slice.
   */
  dispatchListForTenant(
    accountId: string,
    projectId: string,
    limit = 30,
    createdBy?: string,
  ): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
         WHERE account_id = ? AND project_id = ?
           AND (? IS NULL OR created_by = ?)
           AND kind != 'attempt'
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(
        accountId,
        projectId,
        createdBy ?? null,
        createdBy ?? null,
        limit,
      ) as RawDispatchRow[];
    return rows.map(rowToDispatchTask);
  }

  /**
   * Recent dispatch events for the tenant, newest first — the fleet board's
   * audit trail (`fleet.subscribe`).
   *
   * Deliberately NOT `dispatchEventsPending`: that one is the conductor's
   * delivery queue and drains as events are consumed, so a client reading it
   * would see an audit trail that empties itself. This reads the durable log
   * regardless of delivery state.
   */
  dispatchEventsRecent(
    accountId: string,
    projectId: string,
    limit = 50,
  ): DispatchEventRow[] {
    return this.#db
      .prepare(
        `SELECT id, account_id AS accountId, project_id AS projectId, task_id AS taskId,
                type, digest, created_at AS createdAt
         FROM dispatch_events
         WHERE account_id = ? AND project_id = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(accountId, projectId, limit) as DispatchEventRow[];
  }

  /**
   * Task-status rollup for the tenant — the board's headline counters.
   *
   * Computed in SQL over the WHOLE table rather than by counting the capped
   * task list the snapshot ships: a tenant with more than `limit` tasks would
   * otherwise report "3 active" purely because the older ones fell off the page.
   *
   * Loop attempts are excluded (as on every fleet-board read): they are a
   * loop's internals, not conductor dispatches, and get board rows of their
   * own — one per run — in a later slice.
   */
  dispatchStatusCounts(
    accountId: string,
    projectId: string,
  ): { active: number; blocked: number } {
    const row = this.#db
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ('queued','claimed','running','held') THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked
         FROM dispatch_tasks
         WHERE account_id = ? AND project_id = ? AND kind != 'attempt'`,
      )
      .get(accountId, projectId) as { active: number | null; blocked: number | null };
    // SUM over zero rows is NULL, not 0.
    return { active: row.active ?? 0, blocked: row.blocked ?? 0 };
  }

  /**
   * Tasks whose row changed at or after `since` — the delta feed behind
   * `fleet.update`.
   *
   * Inclusive (`>=`) on purpose. `updated_at` is millisecond-granular and a
   * single tick can settle several tasks within the same millisecond, so an
   * exclusive bound would drop every task that shared a timestamp with the
   * watermark. Re-sending a task the client already has is harmless — a delta
   * carries the whole row and is idempotent by construction — whereas dropping
   * one strands a node in a stale state until the next unrelated change.
   *
   * Loop attempts are excluded (as on every fleet-board read): they are a
   * loop's internals, not conductor dispatches, and get board rows of their
   * own — one per run — in a later slice.
   */
  dispatchTasksUpdatedSince(
    accountId: string,
    projectId: string,
    since: number,
  ): DispatchTaskRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM dispatch_tasks
         WHERE account_id = ? AND project_id = ? AND updated_at >= ?
           AND kind != 'attempt'
         ORDER BY updated_at ASC`,
      )
      .all(accountId, projectId, since) as RawDispatchRow[];
    return rows.map(rowToDispatchTask);
  }

  /** Events with an id greater than `sinceId` — strictly increasing, so an
   *  exclusive bound is correct here (unlike the timestamp above). */
  dispatchEventsSince(
    accountId: string,
    projectId: string,
    sinceId: number,
  ): DispatchEventRow[] {
    return this.#db
      .prepare(
        `SELECT id, account_id AS accountId, project_id AS projectId, task_id AS taskId,
                type, digest, created_at AS createdAt
         FROM dispatch_events
         WHERE account_id = ? AND project_id = ? AND id > ?
         ORDER BY id ASC`,
      )
      .all(accountId, projectId, sinceId) as DispatchEventRow[];
  }

  /**
   * Count of live worker tasks — the concurrency-cap read. Loop attempts are
   * workers too, and a held one still holds its session, so both count.
   */
  dispatchActiveSpawnCount(accountId: string, projectId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM dispatch_tasks
         WHERE account_id = ? AND project_id = ?
           AND kind IN ('spawn', 'attempt') AND status IN ('claimed', 'running', 'held')
           -- This daemon's workers only: a satellite's claims run on (and are capped by) that machine.
           AND (claim_owner IS NULL OR claim_owner NOT LIKE 'satellite:%')`,
      )
      .get(accountId, projectId) as { n: number };
    return row.n;
  }

  // ── Dispatch events (durable conductor notifications) ────────────────

  dispatchEventAdd(event: {
    accountId: string;
    projectId: string;
    taskId: string;
    type: "task_done" | "task_failed" | "task_blocked" | "group_done";
    digest: string;
    now: number;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO dispatch_events (account_id, project_id, task_id, type, digest, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(event.accountId, event.projectId, event.taskId, event.type, this.scrubText ? this.scrubText(event.digest) : event.digest, event.now);
  }

  dispatchEventsPending(accountId: string, projectId: string): DispatchEventRow[] {
    return this.#db
      .prepare(
        `SELECT id, account_id AS accountId, project_id AS projectId, task_id AS taskId,
                type, digest, created_at AS createdAt
         FROM dispatch_events
         WHERE account_id = ? AND project_id = ? AND delivered_at IS NULL
         ORDER BY id ASC`,
      )
      .all(accountId, projectId) as DispatchEventRow[];
  }

  dispatchEventsMarkDelivered(ids: number[], now: number): void {
    if (ids.length === 0) return;
    const stmt = this.#db.prepare(
      "UPDATE dispatch_events SET delivered_at = ? WHERE id = ?",
    );
    // Atomic batch: a partial mark-delivered would re-surface some events to the
    // conductor as duplicate notifications (the design promises one batched turn).
    this.#db.transaction(() => {
      for (const id of ids) stmt.run(now, id);
    })();
  }

  /** Tenants that have undelivered events — the delivery pump's work list. */
  dispatchEventTenants(): Array<{ accountId: string; projectId: string }> {
    return this.#db
      .prepare(
        `SELECT DISTINCT account_id AS accountId, project_id AS projectId
         FROM dispatch_events WHERE delivered_at IS NULL`,
      )
      .all() as Array<{ accountId: string; projectId: string }>;
  }

  // ── MCP OAuth credentials ─────────────────────────────────────────────
  //
  // Addressed by tenant + server name + server URL (see the table comment).

  /** A tenant's stored OAuth state for one MCP server, or undefined. */
  getMcpOAuthCredential(
    tenant: { accountId: string; projectId: string },
    server: McpOAuthServerKey,
  ): { client?: Record<string, unknown>; tokens?: Record<string, unknown>; tokensSavedAt?: number } | undefined {
    const row = this.#db
      .prepare(
        `SELECT client_json, tokens_json, tokens_saved_at FROM mcp_oauth_credentials
         WHERE account_id = ? AND project_id = ? AND server = ? AND server_url = ? AND credential = ?`,
      )
      .get(tenant.accountId, tenant.projectId, server.name, server.url, server.slot ?? "") as
      | { client_json: string | null; tokens_json: string | null; tokens_saved_at: number | null }
      | null;
    if (!row) return undefined;
    return {
      ...(row.client_json ? { client: JSON.parse(row.client_json) as Record<string, unknown> } : {}),
      ...(row.tokens_json ? { tokens: JSON.parse(row.tokens_json) as Record<string, unknown> } : {}),
      ...(row.tokens_saved_at !== null ? { tokensSavedAt: row.tokens_saved_at } : {}),
    };
  }

  /** Save the client a server registered for this tenant (dynamic registration). */
  saveMcpOAuthClient(
    tenant: { accountId: string; projectId: string },
    server: McpOAuthServerKey,
    client: object,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO mcp_oauth_credentials (account_id, project_id, server, server_url, credential, client_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(account_id, project_id, server, server_url, credential) DO UPDATE SET
           client_json = excluded.client_json, updated_at = excluded.updated_at`,
      )
      .run(tenant.accountId, tenant.projectId, server.name, server.url, server.slot ?? "", JSON.stringify(client));
  }

  /** Save a tenant's tokens for a server, stamped with when they were issued. */
  saveMcpOAuthTokens(
    tenant: { accountId: string; projectId: string },
    server: McpOAuthServerKey,
    tokens: object,
    savedAtMs: number,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO mcp_oauth_credentials (account_id, project_id, server, server_url, credential, tokens_json, tokens_saved_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(account_id, project_id, server, server_url, credential) DO UPDATE SET
           tokens_json = excluded.tokens_json,
           tokens_saved_at = excluded.tokens_saved_at,
           updated_at = excluded.updated_at`,
      )
      .run(tenant.accountId, tenant.projectId, server.name, server.url, server.slot ?? "", JSON.stringify(tokens), savedAtMs);
  }

  /**
   * Delete one named credential slot of a server for every tenant and URL
   * (the credential was removed). Never the default sign-in (slot ""). Returns
   * the tenants that had a row.
   */
  clearMcpOAuthSlot(server: string, slot: string): Array<{ accountId: string; projectId: string }> {
    if (!slot) return [];
    const rows = this.#db
      .prepare("SELECT DISTINCT account_id, project_id FROM mcp_oauth_credentials WHERE server = ? AND credential = ?")
      .all(server, slot) as Array<{ account_id: string; project_id: string }>;
    this.#db.prepare("DELETE FROM mcp_oauth_credentials WHERE server = ? AND credential = ?").run(server, slot);
    return rows.map((r) => ({ accountId: r.account_id, projectId: r.project_id }));
  }

  /**
   * Forget part of a tenant's OAuth state for a server: its tokens (sign out,
   * or the server rejected them), its client registration, or both. A hard
   * delete on purpose — a credential should not outlive the user's sign-out.
   */
  clearMcpOAuth(
    tenant: { accountId: string; projectId: string },
    server: McpOAuthServerKey,
    what: "tokens" | "client" | "all",
  ): void {
    const where = "account_id = ? AND project_id = ? AND server = ? AND server_url = ? AND credential = ?";
    const args = [tenant.accountId, tenant.projectId, server.name, server.url, server.slot ?? ""] as const;
    if (what === "all") {
      this.#db.prepare(`DELETE FROM mcp_oauth_credentials WHERE ${where}`).run(...args);
      return;
    }
    const cols = what === "tokens" ? "tokens_json = NULL, tokens_saved_at = NULL" : "client_json = NULL";
    this.#db
      .prepare(`UPDATE mcp_oauth_credentials SET ${cols}, updated_at = datetime('now') WHERE ${where}`)
      .run(...args);
  }

  // ── Model catalog cache ───────────────────────────────────────────────

  /**
   * Persist the live model catalog a provider's backend reported. One row
   * per provider id — the latest report wins across daemon lifetimes.
   */
  saveModelCatalog(providerId: string, models: readonly ModelInfo[]): void {
    this.#db
      .prepare(
        `INSERT INTO provider_model_catalogs (provider_id, models_json, cached_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(provider_id) DO UPDATE SET
           models_json = excluded.models_json,
           cached_at = excluded.cached_at`,
      )
      .run(providerId, JSON.stringify(models));
  }

  /** Approve a repo's MCP server (this exact entry) for every backend in a workdir (#395). */
  approveWorkdirMcpServer(
    scope: { accountId: string; projectId: string; workdir: string },
    server: string,
    fingerprint: string,
    approvedBy: string,
  ): void {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO mcp_workdir_approvals (account_id, project_id, workdir, server, fingerprint, approved_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(scope.accountId, scope.projectId, scope.workdir, server, fingerprint, approvedBy);
  }

  /**
   * Every credential value the database holds (docs/secrets-and-memory-design.md
   * §2.2): MCP OAuth tokens and client secrets, and the conductor's API key —
   * matched exactly wherever they show up, never stored again.
   */
  knownSecretValues(): Array<{ label: string; value: string }> {
    const out: Array<{ label: string; value: string }> = [];
    const oauth = this.#db.prepare("SELECT server, credential, client_json, tokens_json FROM mcp_oauth_credentials").all() as Array<{
      server: string;
      credential: string;
      client_json: string | null;
      tokens_json: string | null;
    }>;
    for (const r of oauth) {
      const label = `oauth:${r.credential || r.server}`;
      for (const json of [r.tokens_json, r.client_json]) {
        if (!json) continue;
        try {
          const obj = JSON.parse(json) as Record<string, unknown>;
          for (const k of ["access_token", "refresh_token", "id_token", "client_secret"]) {
            const v = obj[k];
            if (typeof v === "string") out.push({ label, value: v });
          }
        } catch {
          // Unreadable: nothing to match.
        }
      }
    }
    const conductor = this.#db.prepare("SELECT api_key FROM conductor_identity").all() as Array<{ api_key: string }>;
    for (const r of conductor) out.push({ label: "daemon:conductor-key", value: r.api_key });
    return out;
  }

  /** Keep a detected secret (sealed by the caller), or note it was seen again. */
  putCapturedSecret(row: { accountId: string; projectId: string; workstream: string; fingerprint: string; kind: string; sealed: Uint8Array; sessionId?: string; at: number }): void {
    this.#db
      .prepare(
        `INSERT INTO captured_secrets (account_id, project_id, workstream, fingerprint, kind, sealed, session_id, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, project_id, workstream, fingerprint) DO UPDATE SET last_seen = excluded.last_seen, session_id = excluded.session_id`,
      )
      .run(row.accountId, row.projectId, row.workstream, row.fingerprint, row.kind, row.sealed, row.sessionId ?? null, row.at, row.at);
  }

  /** A tenant's kept secrets, newest first, without their values; one workstream's when given. */
  listCapturedSecrets(scope: { accountId: string; projectId: string; workstream?: string }): Array<{ workstream: string; fingerprint: string; kind: string; sessionId: string | null; firstSeen: number; lastSeen: number }> {
    const rows = (
      scope.workstream === undefined
        ? this.#db.prepare("SELECT workstream, fingerprint, kind, session_id, first_seen, last_seen FROM captured_secrets WHERE account_id = ? AND project_id = ? ORDER BY last_seen DESC").all(scope.accountId, scope.projectId)
        : this.#db
            .prepare("SELECT workstream, fingerprint, kind, session_id, first_seen, last_seen FROM captured_secrets WHERE account_id = ? AND project_id = ? AND workstream = ? ORDER BY last_seen DESC")
            .all(scope.accountId, scope.projectId, scope.workstream)
    ) as Array<{ workstream: string; fingerprint: string; kind: string; session_id: string | null; first_seen: number; last_seen: number }>;
    return rows.map((r) => ({ workstream: r.workstream, fingerprint: r.fingerprint, kind: r.kind, sessionId: r.session_id, firstSeen: r.first_seen, lastSeen: r.last_seen }));
  }

  /** A kept secret's sealed value, in one workstream. */
  capturedSecret(scope: { accountId: string; projectId: string; workstream: string; fingerprint: string }): { kind: string; sealed: Uint8Array } | undefined {
    const row = this.#db
      .prepare("SELECT kind, sealed FROM captured_secrets WHERE account_id = ? AND project_id = ? AND workstream = ? AND fingerprint = ?")
      .get(scope.accountId, scope.projectId, scope.workstream, scope.fingerprint) as { kind: string; sealed: Uint8Array } | null;
    return row ?? undefined;
  }

  /** Forget a kept secret; true when there was one. */
  deleteCapturedSecret(scope: { accountId: string; projectId: string; workstream: string; fingerprint: string }): boolean {
    return (
      this.#db
        .prepare("DELETE FROM captured_secrets WHERE account_id = ? AND project_id = ? AND workstream = ? AND fingerprint = ?")
        .run(scope.accountId, scope.projectId, scope.workstream, scope.fingerprint).changes > 0
    );
  }

  /** Forget kept secrets not seen since `before` (ms); returns how many. */
  expireCapturedSecrets(before: number): number {
    return this.#db.prepare("DELETE FROM captured_secrets WHERE last_seen < ?").run(before).changes;
  }

  /** The workstream a folder last resolved to, for this tenant (workstreams §5.1). */
  workstreamFolder(scope: { accountId: string; projectId: string; workdir: string }): string | undefined {
    const row = this.#db
      .prepare("SELECT workstream FROM workstream_folders WHERE account_id = ? AND project_id = ? AND workdir = ?")
      .get(scope.accountId, scope.projectId, scope.workdir) as { workstream: string } | null;
    return row?.workstream;
  }

  /** Every recorded folder by workstream, across tenants (the read fence: workstreams are daemon-wide config). */
  workstreamFoldersByWorkstream(): Map<string, string[]> {
    const rows = this.#db.prepare("SELECT DISTINCT workstream, workdir FROM workstream_folders").all() as { workstream: string; workdir: string }[];
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const list = out.get(r.workstream) ?? [];
      list.push(r.workdir);
      out.set(r.workstream, list);
    }
    return out;
  }

  setWorkstreamFolder(scope: { accountId: string; projectId: string; workdir: string }, workstream: string): void {
    this.#db
      .prepare(
        `INSERT INTO workstream_folders (account_id, project_id, workdir, workstream) VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id, project_id, workdir) DO UPDATE SET workstream = excluded.workstream, updated_at = datetime('now')`,
      )
      .run(scope.accountId, scope.projectId, scope.workdir, workstream);
  }

  /** The (server, fingerprint) pairs a tenant approved for a workdir. */
  workdirMcpApprovals(scope: { accountId: string; projectId: string; workdir: string }): Set<string> {
    const rows = this.#db
      .prepare("SELECT server, fingerprint FROM mcp_workdir_approvals WHERE account_id = ? AND project_id = ? AND workdir = ?")
      .all(scope.accountId, scope.projectId, scope.workdir) as { server: string; fingerprint: string }[];
    return new Set(rows.map((r) => `${r.server}\u0000${r.fingerprint}`));
  }

  /** Persist a window a completed turn reported, in the scope it was seen. */
  saveModelLimits(
    scope: { accountId: string; projectId: string; workdir: string },
    providerId: string,
    model: string,
    contextWindow: number,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO model_context_windows
           (account_id, project_id, workdir, provider_id, model, context_window, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(account_id, project_id, workdir, provider_id, model) DO UPDATE SET
           context_window = excluded.context_window,
           cached_at = excluded.cached_at`,
      )
      .run(scope.accountId, scope.projectId, scope.workdir, providerId, model, contextWindow);
  }

  /** Every persisted window, for warming the in-memory cache at boot. */
  getAllModelLimits(): {
    accountId: string;
    projectId: string;
    workdir: string;
    providerId: string;
    model: string;
    contextWindow: number;
  }[] {
    const rows = this.#db
      .prepare(
        "SELECT account_id, project_id, workdir, provider_id, model, context_window FROM model_context_windows",
      )
      .all() as {
      account_id: string;
      project_id: string;
      workdir: string;
      provider_id: string;
      model: string;
      context_window: number;
    }[];
    return rows
      .filter((r) => typeof r.context_window === "number" && r.context_window > 0)
      .map((r) => ({
        accountId: r.account_id,
        projectId: r.project_id,
        workdir: r.workdir,
        providerId: r.provider_id,
        model: r.model,
        contextWindow: r.context_window,
      }));
  }

  /**
   * The last persisted live model catalog for a provider, or null when that
   * provider has never reported one (first-ever boot) or the stored JSON is
   * unreadable.
   */
  getModelCatalog(providerId: string): ModelInfo[] | null {
    const row = this.#db
      .prepare("SELECT models_json FROM provider_model_catalogs WHERE provider_id = ?")
      .get(providerId) as { models_json: string } | null;
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.models_json);
      if (!Array.isArray(parsed)) return null;
      // Structural validation — a row written by a future/older version with
      // a different shape degrades to the next fallback tier instead of
      // serving malformed entries to pickers.
      const valid = parsed.filter(
        (m): m is ModelInfo =>
          !!m &&
          typeof m === "object" &&
          typeof (m as ModelInfo).value === "string" &&
          typeof (m as ModelInfo).displayName === "string",
      );
      return valid.length > 0 ? valid : null;
    } catch {
      return null;
    }
  }

  // ── Audit ─────────────────────────────────────────────────────────────

  // ── Comparisons (#357) ────────────────────────────────────────────────

  saveCompareRun(run: CompareRunRow): void {
    this.#db
      .prepare(
        `INSERT INTO compare_runs (id, account_id, project_id, parent_session_id, after_turn_id, prompt, targets, kept_session_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET targets = excluded.targets,
           kept_session_id = COALESCE(compare_runs.kept_session_id, excluded.kept_session_id)`,
      )
      .run(
        run.id,
        run.accountId,
        run.projectId,
        run.parentSessionId,
        run.afterTurnId ?? null,
        run.prompt,
        JSON.stringify(run.targets),
        run.keptSessionId ?? null,
        run.createdBy,
        run.createdAt,
      );
  }

  /** A comparison, tenant-scoped (another tenant's id reads as absent). */
  /**
   * Update a comparison that already exists — never re-create one (its
   * session may have been destroyed meanwhile, taking the record with it).
   * A keep, once set, is never cleared.
   */
  updateCompareRun(run: CompareRunRow): void {
    this.#db
      .prepare(
        `UPDATE compare_runs SET targets = ?, kept_session_id = COALESCE(kept_session_id, ?)
         WHERE id = ? AND account_id = ? AND project_id = ?`,
      )
      .run(JSON.stringify(run.targets), run.keptSessionId ?? null, run.id, run.accountId, run.projectId);
  }

  getCompareRun(id: string, accountId: string, projectId: string): CompareRunRow | null {
    const row = this.#db
      .prepare("SELECT * FROM compare_runs WHERE id = ? AND account_id = ? AND project_id = ?")
      .get(id, accountId, projectId) as Record<string, unknown> | null;
    return row ? compareRowFrom(row) : null;
  }

  /** A session's comparisons, newest first. */
  listCompareRuns(parentSessionId: string, accountId: string, projectId: string): CompareRunRow[] {
    const rows = this.#db
      .prepare(
        "SELECT * FROM compare_runs WHERE parent_session_id = ? AND account_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 50",
      )
      .all(parentSessionId, accountId, projectId) as Array<Record<string, unknown>>;
    return rows.map(compareRowFrom);
  }

  /** Connect (replace) a remote for one owner's agents (the git gateway). */
  setGitConnection(c: { owner: string; url: string; kind: string; auth: string; connectedBy: string; ssh?: string }): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO git_connections (owner, url, kind, auth, connected_by, connected_at, ssh) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(c.owner, c.url, c.kind, c.auth, c.connectedBy, Date.now(), c.ssh ?? null);
  }

  /** Disconnect; whether it was connected. Its agents' branch record goes too. */
  removeGitConnection(owner: string, url: string): boolean {
    this.#db.prepare("DELETE FROM git_agent_branches WHERE owner = ? AND url = ?").run(owner, url);
    return this.#db.prepare("DELETE FROM git_connections WHERE owner = ? AND url = ?").run(owner, url).changes > 0;
  }

  /** A branch an agent made (or moved) on a connected remote through the gateway, with the tip it pushed. */
  noteGitAgentBranch(owner: string, url: string, branch: string, tip: string): void {
    this.#db
      .prepare("INSERT INTO git_agent_branches (owner, url, branch, created_at, tip) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner, url, branch) DO UPDATE SET tip = excluded.tip, created_at = excluded.created_at")
      .run(owner, url, branch, Date.now(), tip);
  }

  /** Forget the agents' branches the remote no longer has (one recreated later under that name is someone else's). */
  pruneGitAgentBranches(owner: string, url: string, heads: ReadonlySet<string>, since = Date.now()): void {
    // Only what was recorded before the remote was asked: a branch pushed meanwhile isn't in that answer.
    const rows = this.#db.prepare("SELECT branch FROM git_agent_branches WHERE owner = ? AND url = ? AND created_at < ?").all(owner, url, since) as Array<{ branch: string }>;
    for (const { branch } of rows) {
      if (!heads.has(branch)) this.#db.prepare("DELETE FROM git_agent_branches WHERE owner = ? AND url = ? AND branch = ? AND created_at < ?").run(owner, url, branch, since);
    }
  }

  /** The branches agents made on `url` for `owner`, each with the tip an agent last pushed. */
  gitAgentBranches(owner: string, url: string): Map<string, string> {
    const rows = this.#db.prepare("SELECT branch, tip FROM git_agent_branches WHERE owner = ? AND url = ?").all(owner, url) as Array<{ branch: string; tip: string | null }>;
    return new Map(rows.filter((r) => r.tip).map((r) => [r.branch, r.tip as string]));
  }

  /** A pull request codeoid opened for one of `owner`'s agents (`number` null: it may have been). */
  noteGitPullRequest(owner: string, repo: string, number: number | null, branch: string): void {
    this.#db.prepare("INSERT INTO git_pull_requests (owner, repo, number, branch, created_at) VALUES (?, ?, ?, ?, ?)").run(owner, repo.toLowerCase(), number, branch, Date.now());
  }

  /** The pull requests codeoid opened on `repo` for `owner`'s agents, newest first. */
  gitPullRequests(owner: string, repo: string): Array<{ number: number | null; branch: string; createdAt: number }> {
    return this.#db.prepare("SELECT number, branch, created_at AS createdAt FROM git_pull_requests WHERE owner = ? AND repo = ? ORDER BY created_at DESC, rowid DESC").all(owner, repo.toLowerCase()) as Array<{ number: number | null; branch: string; createdAt: number }>;
  }

  /** One owner's connection for a URL, if any. */
  gitConnection(owner: string, url: string): { owner: string; url: string; kind: "ssh" | "https"; auth: "ssh" | "git-credential" | "token"; connectedBy: string; connectedAt: number; ssh: string | null } | null {
    const row = this.#db
      .prepare("SELECT owner, url, kind, auth, connected_by AS connectedBy, connected_at AS connectedAt, ssh FROM git_connections WHERE owner = ? AND url = ?")
      .get(owner, url) as { owner: string; url: string; kind: string; auth: string; connectedBy: string; connectedAt: number; ssh: string | null } | null;
    if (!row || (row.kind !== "ssh" && row.kind !== "https") || !["ssh", "git-credential", "token"].includes(row.auth)) return null;
    return row as ReturnType<Store["gitConnection"]> & object;
  }

  /** One owner's connections, newest first. */
  listGitConnections(owner: string): Array<{ url: string; kind: string; auth: string; connectedAt: number }> {
    return this.#db.prepare("SELECT url, kind, auth, connected_at AS connectedAt FROM git_connections WHERE owner = ? ORDER BY connected_at DESC").all(owner) as Array<{
      url: string;
      kind: string;
      auth: string;
      connectedAt: number;
    }>;
  }

  audit(subject: string, action: string, sessionId?: string, detail?: string): void {
    // An audit write must NEVER crash the daemon. The session_id FK can fail
    // when the referenced session is no longer in the sessions table — e.g. a
    // client disconnect audited after the session was destroyed, or a resumed
    // session whose row isn't present. That used to throw out of a sync WS
    // close handler → uncaughtException → full daemon shutdown.
    try {
      this.#db
        .prepare(
          "INSERT INTO audit_log (subject, session_id, action, detail) VALUES (?, ?, ?, ?)",
        )
        .run(subject, sessionId ?? null, action, detail && this.scrubText ? this.scrubText(detail) : (detail ?? null));
    } catch {
      // Retry unlinked (FK can't fail) so the entry is still recorded; fold
      // the orphaned session id into the detail. Swallow anything further.
      try {
        const d = sessionId ? `${detail ?? ""} [session=${sessionId}]`.trim() : detail ?? null;
        this.#db
          .prepare(
            "INSERT INTO audit_log (subject, session_id, action, detail) VALUES (?, NULL, ?, ?)",
          )
          .run(subject, action, d);
      } catch (err) {
        console.error(
          `[codeoid/store] audit write failed (swallowed): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ── Federation machines (docs/federation-design.md §6) ────────────────

  upsertMachine(input: {
    id: string;
    label: string;
    identitySub?: string | null;
    trustLevel?: "L0" | "L1" | "L2" | null;
    role: "hub" | "satellite" | "standalone";
    lastSeenAt?: number | null;
    bootId?: string | null;
    capabilities?: Record<string, unknown> | null;
    accountId?: string | null;
    projectId?: string | null;
  }): MachineRow {
    const now = Date.now();
    const capsJson = input.capabilities ? JSON.stringify(input.capabilities) : null;
    this.#db
      .prepare(
        `INSERT INTO machines (id, label, identity_sub, trust_level, role, last_seen_at, boot_id, capabilities, account_id, project_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           identity_sub = COALESCE(excluded.identity_sub, machines.identity_sub),
           trust_level = COALESCE(excluded.trust_level, machines.trust_level),
           role = excluded.role,
           last_seen_at = COALESCE(excluded.last_seen_at, machines.last_seen_at),
           boot_id = COALESCE(excluded.boot_id, machines.boot_id),
           capabilities = COALESCE(excluded.capabilities, machines.capabilities),
           account_id = COALESCE(excluded.account_id, machines.account_id),
           project_id = COALESCE(excluded.project_id, machines.project_id)`,
      )
      .run(
        input.id,
        input.label,
        input.identitySub ?? null,
        input.trustLevel ?? null,
        input.role,
        input.lastSeenAt ?? now,
        input.bootId ?? null,
        capsJson,
        input.accountId ?? null,
        input.projectId ?? null,
        now,
      );
    return this.getMachine(input.id)!;
  }

  touchMachine(id: string, lastSeenAt: number = Date.now()): void {
    this.#db.prepare("UPDATE machines SET last_seen_at = ? WHERE id = ?").run(lastSeenAt, id);
  }

  getMachine(id: string): MachineRow | null {
    const row = this.#db
      .prepare("SELECT * FROM machines WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToMachine(row) : null;
  }

  listMachines(): MachineRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM machines ORDER BY created_at ASC, id ASC")
      .all() as Record<string, unknown>[];
    return rows.map(rowToMachine);
  }

  close(): void {
    this.#db.close();
  }
}

/**
 * Make the database (and its WAL/shm sidecars) readable by the owner only.
 * It holds credentials — MCP OAuth refresh tokens, the conductor's API key —
 * so it gets the same 0600 as config.json and .env. Best-effort: a filesystem
 * without POSIX modes, or an in-memory database, is not an error.
 */
function restrictToOwner(dbPath: string): void {
  if (dbPath === ":memory:") return;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(path)) chmodSync(path, 0o600);
    } catch (err) {
      // Not fatal, but the file holds refresh tokens: say it is not owner-only.
      console.warn(`[codeoid] store: could not restrict ${path} to its owner: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** What a comparison branch's turn did (#357), frozen when it settled. */
export interface CompareBranchResult {
  status: "idle" | "error";
  error?: string;
  reply?: string;
  costUsd?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  files?: { changed: number; insertions: number; deletions: number; paths: string[] };
}

/** One comparison (#357), as stored. */
export interface CompareRunRow {
  id: string;
  accountId: string;
  projectId: string;
  parentSessionId: string;
  afterTurnId?: string;
  prompt: string;
  targets: Array<{
    sessionId?: string;
    providerId: string;
    model?: string;
    /** The branch's compared turn, once its prompt started. */
    baseTurnId?: string;
    /** Why the branch failed to start. */
    error?: string;
    /** Frozen when the compared turn settled: what it did, never what came after. */
    result?: CompareBranchResult;
  }>;
  keptSessionId?: string;
  createdBy: string;
  createdAt: string;
}

function compareRowFrom(row: Record<string, unknown>): CompareRunRow {
  let targets: CompareRunRow["targets"] = [];
  try {
    const parsed = JSON.parse(String(row.targets));
    if (Array.isArray(parsed)) targets = parsed;
  } catch {
    // corrupt row: no targets
  }
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    projectId: String(row.project_id),
    parentSessionId: String(row.parent_session_id),
    ...(row.after_turn_id ? { afterTurnId: String(row.after_turn_id) } : {}),
    prompt: String(row.prompt),
    targets,
    ...(row.kept_session_id ? { keptSessionId: String(row.kept_session_id) } : {}),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}
