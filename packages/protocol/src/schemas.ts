/**
 * Runtime validation schemas for the INBOUND (client → daemon) protocol
 * surface. The daemon validates every frame against these before acting on
 * it; clients may use them to pre-validate.
 *
 * Import via the subpath export — `@highflame/codeoid-protocol/schemas` — which keeps
 * the root package (`@highflame/codeoid-protocol`) dependency-free for type-only
 * consumers. `zod` is an optional peer dependency: only installs that import
 * this module need it.
 *
 * Forward-compat contract (mirrors the "ignore unknown" wire rule):
 *   - Unknown FIELDS on a known message are STRIPPED, never rejected — a
 *     newer client talking to an older daemon must not be turned away.
 *   - Unknown MESSAGE TYPES are rejected (`invalid_request`) — the daemon
 *     cannot act on a verb it doesn't know.
 *   - String/array bounds come from `LIMITS` (published, so clients can
 *     pre-validate instead of discovering limits from errors).
 */

import { z } from "zod";
import type { AuthMsg, ClientMessage } from "./types.js";
import { EFFORT_LEVELS, LIMITS } from "./types.js";

// ── Shared field schemas ──────────────────────────────────────────────────────

const idField = z.string().min(1).max(LIMITS.ID_MAX);
const sessionIdField = z.string().min(1).max(LIMITS.ID_MAX);
const pathField = z.string().max(LIMITS.PATH_MAX);
const nameField = z.string().min(1).max(LIMITS.NAME_MAX);

const base = { id: idField };
/** A workstream id, bounded only: a malformed one must PARSE so the daemon answers `workstream_unknown`. */
const workstreamIdField = z.string().min(1).max(64);

/** A reference asked for (§7.2): absolute folders only, bounded. */
export const workstreamReferenceInputSchema = z
  .object({
    workstream: workstreamIdField,
    paths: z.array(z.string().min(1).max(4096)).max(64).optional(),
  })
  .strict();


// ── Collaboration ─────────────────────────────────────────────────────────────

/**
 * A role→backend binding (`CollaborationRole`). `name` and `providerId` are
 * bounded strings rather than enums: role taxonomy is data (§3), and an
 * unknown provider must reach the daemon so it can name the registered ones
 * back to the caller.
 */
export const collaborationRoleSchema = z.object({
  name: nameField,
  providerId: z.string().min(1).max(64),
  model: z.string().max(LIMITS.MODEL_MAX).optional(),
  count: z.number().int().min(1).max(LIMITS.COLLABORATION_ROLE_COUNT_MAX).optional(),
  purpose: z.string().max(500).optional(),
  /** Opt-in write authority. Absent = read-only (least privilege). */
  write: z.boolean().optional(),
  /**
   * Blackboard artifact scoping. Bounded string arrays here; whether each name
   * is a real kind is checked by the daemon, so an unknown kind gets a specific
   * error naming the valid set instead of an opaque schema rejection. The
   * per-entry 64 is `ARTIFACT_KIND_MAX` (`src/daemon/blackboard/types.ts`) —
   * the daemon's own bound on a stored kind.
   */
  reads: z.array(z.string().min(1).max(64)).max(LIMITS.COLLABORATION_ROLE_SCOPE_MAX).optional(),
  writes: z.array(z.string().min(1).max(64)).max(LIMITS.COLLABORATION_ROLE_SCOPE_MAX).optional(),
});

export const collaborationConfigSchema = z.object({
  goal: z.string().min(1).max(LIMITS.COLLABORATION_GOAL_MAX),
  roles: z.array(collaborationRoleSchema).min(1).max(LIMITS.COLLABORATION_ROLES_MAX),
});

// ── Attachments ───────────────────────────────────────────────────────────────

export const attachmentSchema = z
  .object({
    path: pathField,
    content: z.string().max(LIMITS.ATTACHMENT_CONTENT_MAX).optional(),
    mimeType: z.string().max(256).optional(),
    data: z.string().max(LIMITS.ATTACHMENT_DATA_MAX).optional(),
  })
  .refine((a) => !(a.data !== undefined && a.content !== undefined), {
    message: "content and data are mutually exclusive",
  })
  .refine((a) => !(a.data !== undefined && a.mimeType === undefined), {
    message: "data requires mimeType",
  });

// ── Per-message schemas (one per ClientMessage variant) ───────────────────────

export const pingSchema = z.object({ ...base, type: z.literal("ping") });

/**
 * A session's OS sandbox setting (#448). The provider is a bounded string,
 * not an enum: the daemon answers an unknown one with what it has. Hosts are
 * checked again by the daemon.
 */
export const sessionSandboxSettingSchema = z
  .object({
    provider: z.string().min(1).max(64).optional(),
    network: z.enum(["on", "off", "allowlist"]).optional(),
    allowedHosts: z.array(z.string().min(1).max(253)).max(256).optional(),
    dockerSocket: z.boolean().optional(),
    projectRoots: z.array(z.string().min(1).max(4096)).max(64).optional(),
    addedDirs: z.array(z.string().min(1).max(4096)).max(64).optional(),
  })
  .strict();

export const sessionCreateSchema = z.object({
  ...base,
  type: z.literal("session.create"),
  name: nameField,
  workdir: pathField,
  /**
   * Session role. "conductor" requests THE per-tenant conductor session —
   * the daemon chooses its name/workdir itself, creates it on first request,
   * and returns the existing one afterwards (idempotent). Absent = a normal
   * coding session.
   *
   * Validated as a bounded string, not a literal, on purpose: the frame must
   * PARSE even for a role this daemon doesn't implement (a newer client, a
   * future P4 worker role) — the daemon then fail-closes with a clear
   * "unsupported role" error rather than the schema opaquely rejecting the
   * whole create. Matches the "accept the frame, act on what you understand"
   * wire contract.
   */
  role: z.string().max(LIMITS.NAME_MAX).optional(),
  /**
   * Backend id, validated as a bounded string (not an enum) on purpose: the
   * frame must PARSE for a provider this daemon doesn't know — the daemon
   * then fail-closes with a clear "unknown provider" error instead of the
   * schema opaquely rejecting the whole create.
   */
  providerId: z.string().min(1).max(64).optional(),
  claudeAccount: z.string().min(1).max(64).optional(),
  account: z.string().min(1).max(64).optional(),
  /**
   * Collaborative session config (docs/collaborative-session-design.md §9).
   *
   * Shape only, here. The SEMANTIC rules — provider registered, exactly one
   * orchestrator, orchestrator on claude in v1, model belongs to its role's
   * backend — live in the daemon, not the schema, for the same reason
   * `providerId` is a bounded string rather than an enum: the frame must
   * PARSE so the daemon can answer with a specific, actionable error
   * instead of the schema opaquely rejecting the whole create.
   */
  collaboration: collaborationConfigSchema.optional(),
  /**
   * Model for this session (docs/role-model-binding.md §6.2). Bounded string,
   * validated provider-aware by the daemon — the frame must PARSE so the
   * daemon can answer with a specific error, same rule as `providerId`.
   */
  model: z.string().min(1).max(LIMITS.MODEL_MAX).optional(),
  /** Thinking effort (#417). */
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  /**
   * Activate an installed SDLC pack on this session (ambient mode —
   * docs/pack-loading.md): its constitution is injected into the system
   * prompt, its skills/subagents become available, and — if `packRole` is set
   * — the session runs under that capability role. Bounded string; the daemon
   * fail-closes on an unknown pack. Combined with `collaboration`, the
   * collaboration ADOPTS the pack (docs/role-model-binding.md §6) — role
   * names bind strictly to the pack's declared roles.
   */
  pack: z.string().max(64).optional(),
  /**
   * Capability role (a role name the `pack` declares) to run under — e.g.
   * "reviewer" for a read-only session. Requires `pack`; the daemon
   * fail-closes on a role the pack doesn't declare.
   */
  packRole: z.string().max(64).optional(),
  /** OS sandbox (#448); absent = the daemon's config. */
  sandbox: sessionSandboxSettingSchema.optional(),
  /**
   * Home workstream (docs/workstreams-design.md §5). A bounded string, not an
   * enum of configured ids: the frame must PARSE so the daemon can answer with
   * `workstream_unknown` rather than an opaque schema rejection.
   */
  workstream: workstreamIdField.optional(),
  override: z.object({ token: z.string().min(1).max(128) }).strict().optional(),
  references: z.array(workstreamReferenceInputSchema).max(32).optional(),
});

export const sessionListSchema = z.object({ ...base, type: z.literal("session.list") });

export const sessionAttachSchema = z.object({
  ...base,
  type: z.literal("session.attach"),
  sessionId: sessionIdField,
  resume: z
    .object({
      key: z.string().min(1).max(LIMITS.ID_MAX),
      sinceSeq: z.number().int().nonnegative(),
    })
    .optional(),
});

export const sessionDetachSchema = z.object({
  ...base,
  type: z.literal("session.detach"),
  sessionId: sessionIdField,
});

export const sessionSendSchema = z.object({
  ...base,
  type: z.literal("session.send"),
  sessionId: sessionIdField,
  // The token-bill safety net: see LIMITS.SEND_TEXT_MAX.
  text: z.string().max(LIMITS.SEND_TEXT_MAX),
  attachments: z.array(attachmentSchema).max(LIMITS.ATTACHMENTS_MAX).optional(),
  priority: z.enum(["now", "next", "later"]).optional(),
  clientMsgId: z.string().min(1).max(LIMITS.ID_MAX).optional(),
});

export const sessionInterruptSchema = z.object({
  ...base,
  type: z.literal("session.interrupt"),
  sessionId: sessionIdField,
});

export const sessionApproveSchema = z.object({
  ...base,
  type: z.literal("session.approve"),
  sessionId: sessionIdField,
  approvalId: z.string().min(1).max(LIMITS.ID_MAX),
  approved: z.boolean(),
  updatedInput: z.record(z.string(), z.unknown()).optional(),
  save: z.enum(["session", "repository"]).optional(),
  rules: z.array(z.string().max(1000)).max(50).optional(),
});

const pushTokenField = z.string().min(1).max(LIMITS.PUSH_TOKEN_MAX);

export const pushRegisterSchema = z.object({
  ...base,
  type: z.literal("push.register"),
  token: pushTokenField,
  platform: z.enum(["ios", "android"]),
});

export const pushUnregisterSchema = z.object({
  ...base,
  type: z.literal("push.unregister"),
  token: pushTokenField,
});

export const sessionUiResponseSchema = z
  .object({
    ...base,
    type: z.literal("session.ui_response"),
    sessionId: sessionIdField,
    requestId: z.string().min(1).max(LIMITS.ID_MAX),
    value: z.string().max(LIMITS.UI_TEXT_MAX).optional(),
    confirmed: z.boolean().optional(),
    cancelled: z.boolean().optional(),
  })
  .refine(
    (r) =>
      [r.value, r.confirmed, r.cancelled].filter((v) => v !== undefined)
        .length === 1,
    { message: "exactly one of value, confirmed, or cancelled must be set" },
  );

export const sessionPartActionSchema = z.object({
  ...base,
  type: z.literal("session.part_action"),
  sessionId: sessionIdField,
  messageId: z.string().min(1).max(LIMITS.ID_MAX),
  action: z.string().min(1).max(LIMITS.NAME_MAX),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const sessionCommandsSchema = z.object({
  ...base,
  type: z.literal("session.commands"),
  sessionId: sessionIdField,
});

export const sessionDestroySchema = z.object({
  ...base,
  type: z.literal("session.destroy"),
  sessionId: sessionIdField,
});

export const sessionSetModeSchema = z.object({
  ...base,
  type: z.literal("session.set_mode"),
  sessionId: sessionIdField,
  mode: z.enum(["interactive", "guarded", "autonomous"]),
  maxTurns: z.number().int().positive().max(10_000).optional(),
});

export const sessionSetSandboxSchema = z.object({
  ...base,
  type: z.literal("session.set_sandbox"),
  sessionId: sessionIdField,
  sandbox: sessionSandboxSettingSchema,
});

export const sessionAddReferenceSchema = z.object({
  ...base,
  type: z.literal("session.add_reference"),
  sessionId: sessionIdField,
  workstream: workstreamIdField,
  paths: z.array(z.string().min(1).max(4096)).max(64).optional(),
});

export const sessionRemoveReferenceSchema = z.object({
  ...base,
  type: z.literal("session.remove_reference"),
  sessionId: sessionIdField,
  workstream: workstreamIdField,
});

export const sessionSetWorkstreamSchema = z.object({
  ...base,
  type: z.literal("session.set_workstream"),
  sessionId: sessionIdField,
  workstream: workstreamIdField,
});

export const sessionSandboxDirSchema = z.object({
  ...base,
  type: z.literal("session.sandbox_dir"),
  sessionId: sessionIdField,
  action: z.enum(["add", "remove"]),
  path: z.string().min(1).max(4096),
});

export const sandboxProvidersSchema = z.object({ ...base, type: z.literal("sandbox.providers") });

export const sandboxGitConnectSchema = z.object({
  ...base,
  type: z.literal("sandbox.git_connect"),
  action: z.enum(["connect", "disconnect", "list", "resolve"]),
  url: z.string().min(1).max(2048).optional(),
  path: z.string().min(1).max(4096).optional(),
  remote: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).optional(),
  token: z.string().min(1).max(4096).optional(),
  pullRequests: z.boolean().optional(),
  apiToken: z.string().min(1).max(4096).optional(),
});

export const sessionPinSchema = z.object({
  ...base,
  type: z.literal("session.pin"),
  sessionId: sessionIdField,
  path: pathField,
});

export const sessionUnpinSchema = z.object({
  ...base,
  type: z.literal("session.unpin"),
  sessionId: sessionIdField,
  path: pathField,
});

export const sessionRotateSchema = z.object({
  ...base,
  type: z.literal("session.rotate"),
  sessionId: sessionIdField,
});

export const sessionSearchSchema = z.object({
  ...base,
  type: z.literal("session.search"),
  query: z.string().min(1).max(LIMITS.QUERY_MAX),
  scope: z.enum(["workspace", "all"]).optional(),
  workdir: pathField.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const sessionMcpReconnectSchema = z.object({
  ...base,
  type: z.literal("session.mcp_reconnect"),
  sessionId: sessionIdField,
  // Server names as backends report them, e.g. "slack", "claude.ai Gmail".
  server: z.string().regex(/^[\w .:()-]{1,128}$/),
});

export const sessionMcpRefreshSchema = z.object({
  ...base,
  type: z.literal("session.mcp_refresh"),
  sessionId: sessionIdField,
});

export const mcpApproveSchema = z.object({
  ...base,
  type: z.literal("mcp.approve"),
  sessionId: sessionIdField,
  server: z.string().regex(/^[\w .:()-]{1,128}$/),
  path: z.string().max(4096).optional(),
  fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
});

export const mcpApprovePreviewSchema = z.object({
  ...base,
  type: z.literal("mcp.approve.preview"),
  sessionId: sessionIdField,
  server: z.string().regex(/^[\w .:()-]{1,128}$/),
  path: z.string().max(4096).optional(),
});

export const sessionSetProviderSchema = z.object({
  ...base,
  type: z.literal("session.set_provider"),
  sessionId: sessionIdField,
  // Bounded string, not an enum — the frame must PARSE for a provider this
  // daemon doesn't know so the daemon can fail-close with a clear error.
  providerId: z.string().min(1).max(64),
});

export const sessionSetModelSchema = z.object({
  ...base,
  type: z.literal("session.set_model"),
  sessionId: sessionIdField,
  model: z.string().min(1).max(LIMITS.MODEL_MAX),
  fallbackModel: z.string().max(LIMITS.MODEL_MAX).nullable().optional(),
});

export const sessionSetEffortSchema = z.object({
  ...base,
  type: z.literal("session.set_effort"),
  sessionId: sessionIdField,
  effort: z.enum(EFFORT_LEVELS).nullable(),
});

export const sessionForkSchema = z.object({
  ...base,
  type: z.literal("session.fork"),
  sessionId: sessionIdField,
  name: nameField.optional(),
  providerId: z.string().min(1).max(64).optional(),
  // Git-isolation controls — MUST be validated here or parseClientMessage
  // strips them and the fork handler always sees `undefined` (isolation forced,
  // bind-mode + clean-base-fork dead). Kept in sync with SessionForkMsg.
  isolate: z.boolean().optional(),
  workdir: pathField.optional(),
  baseBranch: nameField.optional(),
  afterTurnId: z.string().min(1).max(128).optional(),
});

export const scrollbackPageSchema = z.object({
  ...base,
  type: z.literal("scrollback.page"),
  sessionId: sessionIdField,
  /** Absent = the NEWEST page (the session's latest history). */
  beforeMessageId: z.string().min(1).max(LIMITS.ID_MAX).optional(),
  maxBytes: z.number().int().min(1).optional(),
});

export const sessionRenameSchema = z.object({
  ...base,
  type: z.literal("session.rename"),
  sessionId: sessionIdField,
  name: nameField,
});

export const fsListSchema = z.object({
  ...base,
  type: z.literal("fs.list"),
  sessionId: sessionIdField,
  path: pathField,
});

export const fsReadSchema = z.object({
  ...base,
  type: z.literal("fs.read"),
  sessionId: sessionIdField,
  path: pathField,
  maxBytes: z.number().int().positive().max(16 * 1024 * 1024).optional(),
});

export const fsBrowseDirSchema = z.object({
  ...base,
  type: z.literal("fs.browse_dir"),
  path: pathField.optional(),
  showHidden: z.boolean().optional(),
});

export const claudeConfigSchema = z.object({
  ...base,
  type: z.literal("claude.config"),
  sessionId: sessionIdField,
});

/**
 * Goal-blackboard inspection. `kind` is a bounded string rather than an enum
 * for the same reason the role scoping fields are: `extra/<key>` is an open
 * namespace, and the daemon's `isValidArtifactKind` gives a specific error
 * naming the valid core kinds instead of an opaque schema rejection.
 */
export const collaborationPanelsSchema = z.object({
  ...base,
  type: z.literal("collaboration.panels"),
  sessionId: sessionIdField,
});

/**
 * Fleet board subscribe/unsubscribe. `scope` is a closed enum so widening it
 * is an explicit, reviewable protocol change: `"tenant"`, or `"machine"`
 * (one machine's tasks of the tenant, federation-design.md §6).
 */
export const fleetSubscribeSchema = z.object({
  ...base,
  type: z.literal("fleet.subscribe"),
  scope: z.enum(["tenant", "machine"]),
  machineId: z.string().min(1).max(128).optional(),
});

export const fleetUnsubscribeSchema = z.object({
  ...base,
  type: z.literal("fleet.unsubscribe"),
});

export const federationListSchema = z.object({
  ...base,
  type: z.literal("federation.list"),
});

export const blackboardIndexSchema = z.object({
  ...base,
  type: z.literal("blackboard.index"),
  sessionId: sessionIdField,
});

export const blackboardReadSchema = z.object({
  ...base,
  type: z.literal("blackboard.read"),
  sessionId: sessionIdField,
  kind: z.string().min(1).max(64),
  slot: z.string().min(1).max(128).nullish(),
  version: z.number().int().positive().optional(),
});

export const modelsListSchema = z.object({
  ...base,
  type: z.literal("models.list"),
  provider: z.string().max(64).optional(),
});

export const sessionExportSchema = z.object({
  ...base,
  type: z.literal("session.export"),
  sessionId: sessionIdField,
  includeMemory: z.boolean().optional(),
  includePinnedFiles: z.boolean().optional(),
  aliasOverride: z.string().max(LIMITS.NAME_MAX).optional(),
  toFile: z.boolean().optional(),
});

export const sessionImportSchema = z
  .object({
    ...base,
    type: z.literal("session.import"),
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("inline"), bundle: z.unknown() }),
      z.object({ kind: z.literal("file"), path: pathField }),
    ]),
    targetWorkdir: pathField,
    nameOverride: nameField.optional(),
    writePinnedFiles: z.boolean().optional(),
  })
  // z.unknown() treats an absent `bundle` as valid; SessionImportMsg requires it.
  // Enforce presence so the import handler never dereferences an undefined bundle.
  .refine((m) => m.source.kind !== "inline" || m.source.bundle !== undefined, {
    message: "inline source requires `bundle`",
  });

export const usageDailySchema = z.object({
  ...base,
  type: z.literal("usage.daily"),
  days: z.number().int().min(1).max(365).optional(),
});

export const settingsSchemaSchema = z.object({
  ...base,
  type: z.literal("settings.schema"),
});

export const settingsGetSchema = z.object({
  ...base,
  type: z.literal("settings.get"),
});

/** A single settings change — value is one of the JSON-serializable kinds. */
const settingValueField = z.union([
  z.string().max(LIMITS.SETTING_VALUE_MAX),
  z.number(),
  z.boolean(),
  z.array(z.string().max(LIMITS.SETTING_VALUE_MAX)).max(256),
  z.null(),
]);

export const settingsSetSchema = z.object({
  ...base,
  type: z.literal("settings.set"),
  patches: z
    .array(
      z.object({
        key: z.string().min(1).max(128),
        value: settingValueField,
      }),
    )
    .min(1)
    .max(256),
});

/**
 * The backends a client may ask to sign in. An explicit enum, not a free
 * string: `start` spawns a process chosen by this value, so the set of things
 * it can name belongs in the validated surface rather than in a lookup that
 * happens to miss.
 */
const loginBackendField = z.enum(["claude", "codex", "antigravity"]);

const claudeAccountNameField = z.string().min(1).max(64);

export const backendLoginStartSchema = z.object({
  ...base,
  type: z.literal("backend.login.start"),
  backend: loginBackendField,
  account: claudeAccountNameField.optional(),
  replace: z.boolean().optional(),
});

/**
 * A backend id an account belongs to. A bounded string, not an enum, so a
 * frame for a backend this daemon lacks still parses and gets a specific
 * error; the daemon checks it against the kinds it knows.
 */
const accountBackendField = z.string().min(1).max(64);
const accountNameField = z.string().min(1).max(64);

export const accountsListSchema = z.object({
  ...base,
  type: z.literal("accounts.list"),
  backend: accountBackendField.optional(),
});

export const accountsSetSchema = z.object({
  ...base,
  type: z.literal("accounts.set"),
  backend: accountBackendField,
  name: accountNameField,
  kind: z.enum(["subscription", "gateway", "api-key", "chatgpt-login", "antigravity-login", "api-keys", "bedrock"]),
  token: z.string().min(1).max(8192).optional(),
  baseUrl: z.string().min(1).max(2048).optional(),
  headers: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
  env: z.record(z.string().min(1).max(128), z.string().min(1).max(8192)).optional(),
  replace: z.boolean().optional(),
});

export const accountsRemoveSchema = z.object({
  ...base,
  type: z.literal("accounts.remove"),
  backend: accountBackendField,
  name: accountNameField,
});

export const accountsSetDefaultSchema = z.object({
  ...base,
  type: z.literal("accounts.set_default"),
  backend: accountBackendField,
  name: accountNameField,
});

export const sessionSetAccountSchema = z.object({
  ...base,
  type: z.literal("session.set_account"),
  sessionId: sessionIdField,
  account: accountNameField.nullable(),
  backend: accountBackendField.optional(),
});

export const claudeAccountsListSchema = z.object({
  ...base,
  type: z.literal("claude.accounts.list"),
});

export const claudeAccountsSetSchema = z.object({
  ...base,
  type: z.literal("claude.accounts.set"),
  name: claudeAccountNameField,
  kind: z.enum(["subscription", "gateway", "api-key"]),
  token: z.string().min(1).max(8192),
  baseUrl: z.string().min(1).max(2048).optional(),
  headers: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
});

export const claudeAccountsRemoveSchema = z.object({
  ...base,
  type: z.literal("claude.accounts.remove"),
  name: claudeAccountNameField,
});

export const claudeAccountsSetDefaultSchema = z.object({
  ...base,
  type: z.literal("claude.accounts.set_default"),
  name: claudeAccountNameField,
});

export const sessionSetClaudeAccountSchema = z.object({
  ...base,
  type: z.literal("session.set_claude_account"),
  sessionId: sessionIdField,
  account: claudeAccountNameField.nullable(),
});

const endpointNameField = z.string().min(1).max(64);
const endpointHeadersField = z.record(z.string().min(1).max(256), z.string().max(8192));
const endpointModelField = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
});

export const providersListSchema = z.object({
  ...base,
  type: z.literal("providers.list"),
});

export const endpointsListSchema = z.object({
  ...base,
  type: z.literal("endpoints.list"),
});

export const endpointsSetSchema = z.object({
  ...base,
  type: z.literal("endpoints.set"),
  name: endpointNameField,
  displayName: z.string().max(128).optional(),
  baseUrl: z.string().min(1).max(2048),
  flavor: z.enum(["openai", "llamacpp"]).optional(),
  apiKey: z.string().max(8192).nullable().optional(),
  headers: endpointHeadersField.optional(),
  models: z.array(endpointModelField).max(500).optional(),
  defaultModel: z.string().min(1).max(256).nullable().optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  mcpServers: z.union([z.literal("all"), z.array(z.string().min(1).max(128)).max(200)]).optional(),
  streamUsage: z.boolean().optional(),
  strictToolSchemas: z.boolean().optional(),
  maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
});

export const endpointsRemoveSchema = z.object({
  ...base,
  type: z.literal("endpoints.remove"),
  name: endpointNameField,
});

export const endpointsTestSchema = z.object({
  ...base,
  type: z.literal("endpoints.test"),
  name: endpointNameField.optional(),
  baseUrl: z.string().min(1).max(2048).optional(),
  flavor: z.enum(["openai", "llamacpp"]).optional(),
  apiKey: z.string().max(8192).nullable().optional(),
  headers: endpointHeadersField.optional(),
});

export const backendLoginSubmitSchema = z.object({
  ...base,
  type: z.literal("backend.login.submit"),
  loginId: z.string().min(1).max(128),
  code: z.string().min(1).max(LIMITS.LOGIN_CODE_MAX),
});

export const backendLoginWaitSchema = z.object({
  ...base,
  type: z.literal("backend.login.wait"),
  loginId: z.string().min(1).max(128),
});

export const backendLoginCancelSchema = z.object({
  ...base,
  type: z.literal("backend.login.cancel"),
  loginId: z.string().min(1).max(128),
});

// ── MCP OAuth ────────────────────────────────────────────────────────────────

const mcpServerNameField = z.string().min(1).max(LIMITS.NAME_MAX);

export const mcpOAuthBeginSchema = z.object({
  ...base,
  type: z.literal("mcp.oauth.begin"),
  server: mcpServerNameField,
  credential: z.string().min(1).max(64).optional(),
});

export const mcpOAuthCompleteSchema = z.object({
  ...base,
  type: z.literal("mcp.oauth.complete"),
  // A callback URL carries a code and state; 8 KiB is far past any real one.
  callbackUrl: z.string().url().max(8192),
});

export const mcpOAuthDisconnectSchema = z.object({
  ...base,
  type: z.literal("mcp.oauth.disconnect"),
  server: mcpServerNameField,
  credential: z.string().min(1).max(64).optional(),
});

export const mcpAdoptSchema = z.object({
  ...base,
  type: z.literal("mcp.adopt"),
  server: mcpServerNameField,
  sessionId: sessionIdField.optional(),
  url: z.string().max(2048).optional(),
});

// ── Skill command pre-approval (#348) ─────────────────────────────────────────

/** As the daemon's isUngrantableSkillCommand: `Bash(<cmd>)` must survive the
 *  Claude CLI's --allowedTools splitter (one parens flag, not a depth; a
 *  comma or space outside it ends a rule) as exactly itself. */
function survivesRuleSplit(cmd: string): boolean {
  let inParens = false;
  for (const ch of `Bash(${cmd.trim()})`) {
    if (ch === "(") inParens = true;
    else if (ch === ")") inParens = false;
    else if (!inParens && (ch === "," || ch === " ")) return false;
  }
  return true;
}

function parensBalanced(s: string): boolean {
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth += 1;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

export const sessionTurnsSchema = z.object({
  ...base,
  type: z.literal("session.turns"),
  sessionId: sessionIdField,
});

export const sessionApprovalsSchema = z.object({
  ...base,
  type: z.literal("session.approvals"),
  sessionId: sessionIdField,
});

export const sessionRewindSchema = z.object({
  ...base,
  type: z.literal("session.rewind"),
  sessionId: sessionIdField,
  turnId: z.string().min(1).max(128),
  restoreFiles: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  force: z.boolean().optional(),
  planId: z.string().min(1).max(64).optional(),
});

export const sessionCompareSchema = z.object({
  ...base,
  type: z.literal("session.compare"),
  sessionId: sessionIdField,
  prompt: z.string().min(1).max(LIMITS.SEND_TEXT_MAX),
  targets: z
    .array(
      z.object({
        providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i).max(64),
        // A model id, never a flag or control text (it reaches CLI argv and terminals).
        model: z
          .string()
          .regex(/^[\w.:/@+][\w.:/@+-]*$/)
          .refine((m) => !m.includes(".."), "not a model id")
          .max(200)
          .optional(),
      }),
    )
    .min(2)
    .max(4),
  afterTurnId: z.string().min(1).max(128).optional(),
});

// ── Routines (docs/routines.md) ───────────────────────────────────────────────
// Shape and bounds only; the daemon's RoutineService validates semantics
// (cron syntax, timezones, workdir, provider, ranges) with specific messages.

const routineRef = z.string().min(1).max(LIMITS.ID_MAX);
const routineScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), expr: z.string().min(1).max(256), timezone: z.string().min(1).max(64).optional() }),
  z.object({ kind: z.literal("every"), seconds: z.number().int().positive() }),
  z.object({ kind: z.literal("once"), at: z.string().min(1).max(64) }),
]);
// A loop routine's contract: the bounds of loop.start (below).
const routineLoopCheckSchema = z.object({
  id: z.string().min(1).max(40).optional(),
  command: z.string().min(1).max(4_000),
  timeoutSec: z.number().int().min(1).max(3_600).optional(),
  expectTests: z.boolean().optional(),
});
const routineLoopFields = {
  checks: z.array(routineLoopCheckSchema).min(1).max(10),
  toolBudget: z.number().int().min(1).max(1_000),
  limits: z.object({
    attempts: z.number().int().min(1).max(10).optional(),
    attemptMinutes: z.number().int().min(1).max(240).optional(),
    runMinutes: z.number().int().min(1).max(1_440).optional(),
  }),
};
const routineLoopSchema = z.object({
  checks: routineLoopFields.checks,
  toolBudget: routineLoopFields.toolBudget.optional(),
  limits: routineLoopFields.limits.optional(),
});
/** On update, merged over the current loop: every field optional. */
const routineLoopPatchSchema = z.object({
  checks: routineLoopFields.checks.optional(),
  toolBudget: routineLoopFields.toolBudget.optional(),
  limits: routineLoopFields.limits.optional(),
});
const routineSpecFields = {
  name: z.string().min(1).max(LIMITS.NAME_MAX),
  prompt: z.string().min(1).max(20_000),
  workdir: pathField.min(1),
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(LIMITS.MODEL_MAX),
  schedule: routineScheduleSchema,
  check: z.object({ command: z.string().min(1).max(4_000), timeoutSeconds: z.number().int().positive().optional() }),
  approvals: z.enum(["autonomous", "guarded"]),
  toolBudget: z.number().int(),
  maxMinutes: z.number().int(),
  maxCostUsd: z.number(),
  dailyCostUsd: z.number(),
  session: z.enum(["fresh", "persistent"]),
  worktree: z.boolean(),
  overlap: z.enum(["skip", "queue"]),
  catchUp: z.boolean(),
  jitterSeconds: z.number().int(),
  notify: z.enum(["on_change", "always", "never"]),
  keepSessions: z.number().int(),
  api: z.boolean(),
  failurePauseAfter: z.number().int(),
  sandbox: sessionSandboxSettingSchema,
};
const routineSpecSchema = z.object({
  name: routineSpecFields.name,
  prompt: routineSpecFields.prompt,
  workdir: routineSpecFields.workdir,
  provider: routineSpecFields.provider.optional(),
  model: routineSpecFields.model.optional(),
  schedule: routineSpecFields.schedule.optional(),
  check: routineSpecFields.check.optional(),
  approvals: routineSpecFields.approvals.optional(),
  toolBudget: routineSpecFields.toolBudget.optional(),
  maxMinutes: routineSpecFields.maxMinutes.optional(),
  maxCostUsd: routineSpecFields.maxCostUsd.optional(),
  dailyCostUsd: routineSpecFields.dailyCostUsd.optional(),
  session: routineSpecFields.session.optional(),
  worktree: routineSpecFields.worktree.optional(),
  overlap: routineSpecFields.overlap.optional(),
  catchUp: routineSpecFields.catchUp.optional(),
  jitterSeconds: routineSpecFields.jitterSeconds.optional(),
  notify: routineSpecFields.notify.optional(),
  keepSessions: routineSpecFields.keepSessions.optional(),
  api: routineSpecFields.api.optional(),
  failurePauseAfter: routineSpecFields.failurePauseAfter.optional(),
  sandbox: routineSpecFields.sandbox.optional(),
  loop: routineLoopSchema.optional(),
});
/** An update: every field optional, and `null` clears an optional one. */
const routinePatchSchema = z
  .object(
    Object.fromEntries(Object.entries(routineSpecFields).map(([k, v]) => [k, v.nullable().optional()])) as {
      [K in keyof typeof routineSpecFields]: z.ZodOptional<z.ZodNullable<(typeof routineSpecFields)[K]>>;
    },
  )
  .extend({ loop: routineLoopPatchSchema.nullable().optional() });

// ── Evidence (docs/loop-engineering-design.md §7) ─────────────────────────────

export const evidenceGetSchema = z.object({ ...base, type: z.literal("evidence.get"), evidenceId: idField });

// ── Loops (docs/loop-engineering-design.md) ───────────────────────────────────

const loopCheckSchema = z.object({
  id: z.string().min(1).max(40).optional(),
  command: z.string().min(1).max(4_000),
  timeoutSec: z.number().int().min(1).max(3_600).optional(),
  expectTests: z.boolean().optional(),
});

export const loopStartSchema = z.object({
  ...base,
  type: z.literal("loop.start"),
  objective: z.string().min(1).max(8_000),
  workdir: z.string().min(1).max(LIMITS.PATH_MAX),
  checks: z.array(loopCheckSchema).min(1).max(10),
  provider: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(200).optional(),
  sandbox: sessionSandboxSettingSchema.optional(),
  toolBudget: z.number().int().min(1).max(1_000).optional(),
  limits: z
    .object({
      attempts: z.number().int().min(1).max(10).optional(),
      attemptMinutes: z.number().int().min(1).max(240).optional(),
      runMinutes: z.number().int().min(1).max(1_440).optional(),
    })
    .optional(),
});
export const loopListSchema = z.object({ ...base, type: z.literal("loop.list"), limit: z.number().int().min(1).max(200).optional() });
export const loopGetSchema = z.object({ ...base, type: z.literal("loop.get"), runId: idField, events: z.boolean().optional() });
export const loopControlSchema = z.object({
  ...base,
  type: z.enum(["loop.cancel", "loop.pause", "loop.resume"]),
  runId: idField,
});
export const loopSteerSchema = z.object({ ...base, type: z.literal("loop.steer"), runId: idField, text: z.string().min(1).max(8_000) });

const loopWatchCiSchema = z.object({
  ciName: z.string().min(1).max(200),
  app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/).optional(),
  command: z.string().min(1).max(4_000),
  timeoutSec: z.number().int().min(1).max(3_600).optional(),
  expectTests: z.boolean().optional(),
});
const loopWatchSpecFields = {
  branches: z.array(z.string().min(1).max(200)).min(1).max(20),
  myPrs: z.boolean(),
  ci: z.array(loopWatchCiSchema).min(1).max(10),
  review: z.object({
    enabled: z.boolean(),
    allow: z.array(z.string().min(1).max(39)).max(20).optional(),
    mention: z.string().min(2).max(64).optional(),
  }),
  trust: z.array(z.string().min(1).max(39)).max(20),
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(200),
  toolBudget: z.number().int().min(1).max(1_000),
  limits: z.object({
    attempts: z.number().int().min(1).max(10).optional(),
    attemptMinutes: z.number().int().min(1).max(240).optional(),
    runMinutes: z.number().int().min(1).max(1_440).optional(),
  }),
  maxRunsPerHour: z.number().int().min(1).max(60),
};
const loopWatchPatchSchema = z.object(
  Object.fromEntries(Object.entries(loopWatchSpecFields).map(([k, v]) => [k, v.optional()])) as {
    [K in keyof typeof loopWatchSpecFields]: z.ZodOptional<(typeof loopWatchSpecFields)[K]>;
  },
);
/**
 * `true`: vouch for each watched branch's head as it is now. A record of
 * branch to commit (its full id: 40 hex characters, or 64 for SHA-256; never a
 * prefix): only for those branches, and only while each head is still that
 * commit (compare-and-set).
 */
const trustHeadSchema = z.union([
  z.boolean(),
  z
    .record(z.string().min(1).max(200), z.string().regex(/^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/, "a full commit id (40 or 64 hex characters), not a prefix"))
    .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 20, "name 1–20 branches"),
]);
export const loopWatchCreateSchema = z.object({
  ...base,
  type: z.literal("loop.watch.create"),
  spec: loopWatchPatchSchema.extend({ workdir: z.string().min(1).max(LIMITS.PATH_MAX), ci: loopWatchSpecFields.ci }),
  trustHead: trustHeadSchema.optional(),
});
export const loopWatchListSchema = z.object({ ...base, type: z.literal("loop.watch.list") });
export const loopWatchRefSchema = z.object({
  ...base,
  type: z.enum(["loop.watch.get", "loop.watch.delete", "loop.watch.poll"]),
  watchId: idField,
});
export const loopWatchUpdateSchema = z.object({
  ...base,
  type: z.literal("loop.watch.update"),
  watchId: idField,
  enabled: z.boolean().optional(),
  spec: loopWatchPatchSchema.optional(),
  trustHead: trustHeadSchema.optional(),
});

export const routineCreateSchema = z.object({ ...base, type: z.literal("routine.create"), spec: routineSpecSchema });
export const routineUpdateSchema = z.object({
  ...base,
  type: z.literal("routine.update"),
  routine: routineRef,
  spec: routinePatchSchema.optional(),
  enabled: z.boolean().optional(),
});
export const routineDeleteSchema = z.object({ ...base, type: z.literal("routine.delete"), routine: routineRef });
export const routineListSchema = z.object({ ...base, type: z.literal("routine.list") });
export const routineGetSchema = z.object({
  ...base,
  type: z.literal("routine.get"),
  routine: routineRef,
  runs: z.number().int().min(0).max(100).optional(),
});
export const routineRunSchema = z.object({
  ...base,
  type: z.literal("routine.run"),
  routine: routineRef,
  payload: z.string().max(16_000).optional(),
});
export const routineCancelRunSchema = z.object({ ...base, type: z.literal("routine.cancel_run"), runId: idField });
export const routineRunsSchema = z.object({
  ...base,
  type: z.literal("routine.runs"),
  routine: routineRef,
  limit: z.number().int().min(1).max(200).optional(),
  before: z.string().min(1).max(64).optional(),
  runId: z.string().min(1).max(64).optional(),
});
export const routineTokenSchema = z.object({ ...base, type: z.literal("routine.token"), routine: routineRef });
export const routinePreviewSchema = z.object({
  ...base,
  type: z.literal("routine.preview"),
  schedule: routineScheduleSchema,
  count: z.number().int().min(1).max(20).optional(),
});

export const compareGetSchema = z.object({ ...base, type: z.literal("compare.get"), compareId: z.string().min(1).max(128) });
export const compareListSchema = z.object({ ...base, type: z.literal("compare.list"), sessionId: sessionIdField });
export const compareKeepSchema = z.object({
  ...base,
  type: z.literal("compare.keep"),
  compareId: z.string().min(1).max(128),
  sessionId: sessionIdField,
  discardOthers: z.boolean().optional(),
});

export const worktreeTrustSchema = z.object({
  ...base,
  type: z.literal("worktree.trust"),
  dir: pathField.min(1),
  dryRun: z.boolean().optional(),
  off: z.boolean().optional(),
  recipeHash: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
});

export const workstreamListSchema = z.object({ ...base, type: z.literal("workstream.list") });
export const workstreamResolveSchema = z.object({
  ...base,
  type: z.literal("workstream.resolve"),
  workdir: pathField.min(1),
  workstream: workstreamIdField.optional(),
});

// Items are bounded objects here: their SHAPE is the daemon's config schema's
// to judge (one rule, one error message), not the wire's.
const configItemField = z.record(z.string().max(128), z.unknown()).refine((o) => JSON.stringify(o).length <= 64 * 1024, "too large");
export const workstreamUpsertSchema = z.object({ ...base, type: z.literal("workstream.upsert"), item: configItemField });
export const workstreamDeleteSchema = z.object({ ...base, type: z.literal("workstream.delete"), workstream: workstreamIdField });
export const workstreamSettingsSchema = z.object({
  ...base,
  type: z.literal("workstream.settings"),
  isolateGlobalServers: z.boolean().optional(),
  default: workstreamIdField.nullable().optional(),
});
export const credentialListSchema = z.object({ ...base, type: z.literal("credential.list") });
export const credentialUpsertSchema = z.object({ ...base, type: z.literal("credential.upsert"), item: configItemField });
// A credential's id shape (the daemon's config rule): no line breaks or spaces reach an audit row.
const credentialIdField = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
export const credentialDeleteSchema = z.object({ ...base, type: z.literal("credential.delete"), credential: credentialIdField });
export const credentialSetValueSchema = z.object({
  ...base,
  type: z.literal("credential.set_value"),
  credential: credentialIdField,
  value: z.string().max(LIMITS.SETTING_VALUE_MAX).nullable(),
});

// A kept secret's fingerprint (secrets/fingerprint.ts: 8 hex characters) and its workstream ('' = none).
const fingerprintField = z.string().regex(/^[0-9a-f]{8}$/);
const keptWorkstreamField = z.union([z.literal(""), workstreamIdField]);
export const secretListSchema = z.object({ ...base, type: z.literal("secret.list"), workstream: keptWorkstreamField.optional() });
export const secretRevealSchema = z.object({ ...base, type: z.literal("secret.reveal"), workstream: keptWorkstreamField, fingerprint: fingerprintField });
export const secretForgetSchema = z.object({ ...base, type: z.literal("secret.forget"), workstream: keptWorkstreamField, fingerprint: fingerprintField });

// Saved approval rules (docs/secrets-and-memory-design.md §4.1). A rule's text is read by the daemon (approval-rules/rules.ts).
const approvalRuleScopeField = z.enum(["session", "repository", "workstream", "everywhere"]);
export const approvalRulesListSchema = z.object({ ...base, type: z.literal("approval_rules.list") });
export const approvalRulesAddSchema = z.object({
  ...base,
  type: z.literal("approval_rules.add"),
  rule: z.string().min(1).max(1000),
  effect: z.enum(["allow", "deny"]),
  scope: approvalRuleScopeField,
  sessionId: sessionIdField.optional(),
  workdir: pathField.min(1).optional(),
  workstream: workstreamIdField.optional(),
});
export const approvalRulesRemoveSchema = z.object({ ...base, type: z.literal("approval_rules.remove"), ruleId: z.string().min(1).max(LIMITS.ID_MAX) });

const pairingCodeField = z.string().min(4).max(32).regex(/^[0-9A-Za-z-]+$/);
export const mcpConnectionsListSchema = z.object({ ...base, type: z.literal("mcp.connections.list") });
export const mcpConnectionsApproveSchema = z.object({ ...base, type: z.literal("mcp.connections.approve"), code: pairingCodeField, autonomous: z.boolean().optional(), git: z.boolean().optional(), unsandboxed: z.boolean().optional() });
export const mcpConnectionsPermitSchema = z.object({ ...base, type: z.literal("mcp.connections.permit"), connectionId: z.string().min(1).max(LIMITS.ID_MAX), git: z.boolean().optional(), unsandboxed: z.boolean().optional() });
export const mcpConnectionsDenySchema = z.object({ ...base, type: z.literal("mcp.connections.deny"), code: pairingCodeField });
export const mcpConnectionsRevokeSchema = z.object({ ...base, type: z.literal("mcp.connections.revoke"), connectionId: z.string().min(1).max(LIMITS.ID_MAX) });

export const skillGrantSchema = z.object({
  ...base,
  type: z.literal("skill.grant"),
  workdir: pathField.min(1),
  // As a skill declares it inside !`…`: one line, no backticks (the same shape
  // the provider extracts from a blocked expansion). The grant becomes a
  // `Bash(…)` permission rule that also covers the agent's Bash tool, so — as
  // the provider's isUngrantableSkillCommand — no `*` wildcard, no unbalanced
  // parenthesis (it would end the rule early in the comma-joined rule list),
  // no backslash before a paren.
  command: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[^`\n\r*]+$/, "a skill command is one line with no backtick and no * wildcard")
    .refine(
      (c) => !/\\[()]/.test(c) && !c.trim().endsWith("\\") && parensBalanced(c) && survivesRuleSplit(c),
      "a skill command must stay one exact Bash(…) rule: balanced parentheses, and nothing after an inner ')' that would split it",
    )
    // Whitespace-only would be stored as `Bash()` — every Bash command.
    .refine((c) => c.trim().length > 0, "a skill command cannot be blank"),
  allowed: z.boolean(),
});

// ── The unions ────────────────────────────────────────────────────────────────

// ── SDLC pipeline ─────────────────────────────────────────────────────────────

const phaseDefSchema = z.object({
  id: z.string().min(1).max(LIMITS.ID_MAX),
  name: z.string().max(LIMITS.NAME_MAX).optional(),
  kind: z.string().min(1).max(64),
  skill: z.string().max(64).optional(),
  gate: z.string().max(64).optional(),
  entryGate: z.string().max(64).optional(),
  // min(1): an empty string would persist as a phantom "phase-pin" that wins
  // the model-binding chain while meaning nothing (same bounds as roleBindings).
  provider: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(LIMITS.MODEL_MAX).optional(),
  role: z.string().max(64).optional(),
  reads: z.array(z.string().max(256)).max(128).optional(),
  writes: z.string().max(256).optional(),
  onFail: z
    .union([
      z.object({ action: z.literal("halt") }),
      z.object({ action: z.literal("retry"), max: z.number().int().positive().max(100) }),
      z.object({ action: z.literal("abort") }),
    ])
    .optional(),
});

// `phases` and `pack` are mutually exclusive; neither is allowed too (the daemon
// falls back to its configured defaultPack). A `.refine()` on a discriminated-
// union member is fine under Zod 4 (see sessionUiResponseSchema above), so we
// enforce the constraint at the schema layer rather than only in the handler.
export const pipelineCreateSchema = z
  .object({
    ...base,
    type: z.literal("pipeline.create"),
    name: nameField,
    phases: z.array(phaseDefSchema).min(1).max(64).optional(),
    pack: z.string().max(64).optional(),
    spec: z.string().max(LIMITS.SEND_TEXT_MAX).optional(),
    workdir: pathField.optional(),
    /** Backend for the run's bound session (default: the daemon's default provider). */
    providerId: z.string().max(64).optional(),
    /** Invocation-time role→model bindings, keyed by role name (the CLI's
     *  `--role` flags compiled — docs/role-model-binding.md §3). */
    roleBindings: z
      .record(
        z.string().min(1).max(64),
        z.object({
          provider: z.string().min(1).max(64),
          model: z.string().min(1).max(LIMITS.MODEL_MAX).optional(),
        }),
      )
      .refine((r) => Object.keys(r).length <= 32, { message: "too many role bindings (max 32)" })
      .optional(),
  })
  .refine((m) => !(m.phases !== undefined && m.pack !== undefined), {
    message: "provide either `phases` or `pack`, not both",
  });

export const pipelineListSchema = z.object({
  ...base,
  type: z.literal("pipeline.list"),
});

export const pipelineGetSchema = z.object({
  ...base,
  type: z.literal("pipeline.get"),
  pipelineId: idField,
});

export const pipelineAdvanceSchema = z.object({
  ...base,
  type: z.literal("pipeline.advance"),
  pipelineId: idField,
});

export const pipelineAnswerSchema = z.object({
  ...base,
  type: z.literal("pipeline.answer"),
  pipelineId: idField,
  requestId: z.string().min(1).max(LIMITS.ID_MAX),
  approved: z.boolean(),
  value: z.string().max(LIMITS.SEND_TEXT_MAX).optional(),
});

export const pipelineAbortSchema = z.object({
  ...base,
  type: z.literal("pipeline.abort"),
  pipelineId: idField,
});

// Revise a halted phase: re-run it with human feedback (docs/pipeline-run.md).
export const pipelineReviseSchema = z.object({
  ...base,
  type: z.literal("pipeline.revise"),
  pipelineId: idField,
  requestId: z.string().min(1).max(LIMITS.ID_MAX),
  feedback: z.string().min(1).max(LIMITS.SEND_TEXT_MAX),
});

// ── Pack management (dynamic pack loading — docs/pack-loading.md) ──────────────

/** A git URL (registry) or a filesystem path — bounded, not otherwise validated
 *  (git itself rejects a bad URL; the handler confines dir installs). */
const gitUrlField = z.string().min(1).max(512);
const gitRefField = z.string().min(1).max(256);

export const pipelinePackListSchema = z.object({
  ...base,
  type: z.literal("pipeline.pack.list"),
});

export const pipelineRegistryAddSchema = z.object({
  ...base,
  type: z.literal("pipeline.registry.add"),
  url: gitUrlField,
  name: nameField.optional(),
  ref: gitRefField.optional(),
});

export const pipelineRegistryRefreshSchema = z.object({
  ...base,
  type: z.literal("pipeline.registry.refresh"),
  name: nameField.optional(),
});

// Install a pack by its registry `id` OR from a local `dir` — exactly one.
export const pipelinePackInstallSchema = z
  .object({
    ...base,
    type: z.literal("pipeline.pack.install"),
    packId: idField.optional(),
    dir: pathField.optional(),
    trusted: z.boolean().optional(),
  })
  .refine((m) => (m.packId === undefined) !== (m.dir === undefined), {
    message: "provide either `packId` or `dir`, not both",
  });

export const pipelinePackRemoveSchema = z.object({
  ...base,
  type: z.literal("pipeline.pack.remove"),
  packId: idField,
});

export const pipelinePackTrustSchema = z.object({
  ...base,
  type: z.literal("pipeline.pack.trust"),
  packId: idField,
  trusted: z.boolean(),
});

export const pipelinePackSelectSchema = z.object({
  ...base,
  type: z.literal("pipeline.pack.select"),
  // `null` clears the selected (default) pack.
  packId: idField.nullable(),
});

export const clientMessageSchema = z.discriminatedUnion("type", [
  pingSchema,
  sessionCreateSchema,
  sessionListSchema,
  sessionAttachSchema,
  sessionDetachSchema,
  sessionSendSchema,
  sessionInterruptSchema,
  sessionApproveSchema,
  sessionUiResponseSchema,
  sessionPartActionSchema,
  sessionCommandsSchema,
  sessionDestroySchema,
  sessionSetModeSchema,
  sessionSetSandboxSchema,
  sessionSandboxDirSchema,
  sessionAddReferenceSchema,
  sessionRemoveReferenceSchema,
  sessionSetWorkstreamSchema,
  sandboxProvidersSchema,
  sandboxGitConnectSchema,
  sessionPinSchema,
  sessionUnpinSchema,
  sessionRotateSchema,
  sessionSearchSchema,
  sessionSetModelSchema,
  sessionSetEffortSchema,
  sessionSetProviderSchema,
  sessionMcpReconnectSchema,
  sessionMcpRefreshSchema,
  mcpApproveSchema,
  mcpApprovePreviewSchema,
  sessionForkSchema,
  scrollbackPageSchema,
  sessionRenameSchema,
  fsListSchema,
  fsReadSchema,
  fsBrowseDirSchema,
  claudeConfigSchema,
  blackboardIndexSchema,
  blackboardReadSchema,
  collaborationPanelsSchema,
  modelsListSchema,
  sessionExportSchema,
  sessionImportSchema,
  settingsSchemaSchema,
  settingsGetSchema,
  settingsSetSchema,
  backendLoginStartSchema,
  backendLoginSubmitSchema,
  backendLoginCancelSchema,
  backendLoginWaitSchema,
  skillGrantSchema,
  worktreeTrustSchema,
  workstreamListSchema,
  workstreamResolveSchema,
  workstreamUpsertSchema,
  workstreamDeleteSchema,
  workstreamSettingsSchema,
  credentialListSchema,
  credentialUpsertSchema,
  credentialDeleteSchema,
  credentialSetValueSchema,
  secretListSchema,
  secretRevealSchema,
  secretForgetSchema,
  approvalRulesListSchema,
  approvalRulesAddSchema,
  approvalRulesRemoveSchema,
  mcpConnectionsListSchema,
  mcpConnectionsApproveSchema,
  mcpConnectionsPermitSchema,
  mcpConnectionsDenySchema,
  mcpConnectionsRevokeSchema,
  sessionTurnsSchema,
  sessionApprovalsSchema,
  claudeAccountsListSchema,
  claudeAccountsSetSchema,
  claudeAccountsRemoveSchema,
  claudeAccountsSetDefaultSchema,
  sessionSetClaudeAccountSchema,
  accountsListSchema,
  accountsSetSchema,
  accountsRemoveSchema,
  accountsSetDefaultSchema,
  sessionSetAccountSchema,
  providersListSchema,
  endpointsListSchema,
  endpointsSetSchema,
  endpointsRemoveSchema,
  endpointsTestSchema,
  sessionRewindSchema,
  sessionCompareSchema,
  compareGetSchema,
  routineCreateSchema,
  routineUpdateSchema,
  routineDeleteSchema,
  routineListSchema,
  routineGetSchema,
  routineRunSchema,
  routineCancelRunSchema,
  routineRunsSchema,
  routineTokenSchema,
  routinePreviewSchema,
  evidenceGetSchema,
  loopStartSchema,
  loopListSchema,
  loopGetSchema,
  loopControlSchema,
  loopSteerSchema,
  loopWatchCreateSchema,
  loopWatchListSchema,
  loopWatchRefSchema,
  loopWatchUpdateSchema,
  compareListSchema,
  compareKeepSchema,
  mcpOAuthBeginSchema,
  mcpOAuthCompleteSchema,
  mcpOAuthDisconnectSchema,
  mcpAdoptSchema,
  usageDailySchema,
  pipelineCreateSchema,
  pipelineListSchema,
  pipelineGetSchema,
  pipelineAdvanceSchema,
  pipelineAnswerSchema,
  pipelineAbortSchema,
  pipelineReviseSchema,
  pipelinePackListSchema,
  pipelineRegistryAddSchema,
  pipelineRegistryRefreshSchema,
  pipelinePackInstallSchema,
  pipelinePackRemoveSchema,
  pipelinePackTrustSchema,
  pipelinePackSelectSchema,
  pushRegisterSchema,
  pushUnregisterSchema,
  fleetSubscribeSchema,
  fleetUnsubscribeSchema,
  federationListSchema,
]);

/**
 * The auth handshake frame — validated separately from `ClientMessage`
 * because it is the only frame accepted pre-authentication and carries no
 * request `id`.
 */
export const authMsgSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(1).max(16_384),
  protocolVersion: z.number().int().positive().optional(),
  capabilities: z.array(z.string().max(64)).max(64).optional(),
  client: z.string().max(128).optional(),
});

// ── Parse helpers ─────────────────────────────────────────────────────────────

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Compact, single-line summary of a Zod error — safe to echo to clients. */
function summarize(error: z.ZodError): string {
  const issues = error.issues;
  const first = issues[0];
  if (!first) return "invalid message";
  const path = first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  const head = `${path}${first.message}`.slice(0, 300);
  return issues.length > 1 ? `${head} (+${issues.length - 1} more)` : head;
}

/**
 * Validate an inbound post-auth frame. Returns the PARSED value (unknown
 * fields stripped) — callers should act on `value`, not the raw input.
 */
export function parseClientMessage(input: unknown): ParseResult<ClientMessage> {
  const result = clientMessageSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data as ClientMessage };
  return { ok: false, error: summarize(result.error) };
}

/** Validate the first (pre-auth) frame of a connection. */
export function parseAuthMsg(input: unknown): ParseResult<AuthMsg> {
  const result = authMsgSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data as AuthMsg };
  return { ok: false, error: summarize(result.error) };
}
