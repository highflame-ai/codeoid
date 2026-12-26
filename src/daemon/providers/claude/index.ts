/**
 * ClaudeProvider — wraps the Claude Agent SDK query loop and emits ProviderEvents.
 *
 * Owns all Claude-specific state:
 *   - claudeCodeSessionId (the backing SDK session, separate from codeoid's session.id)
 *   - hasQueried / backingRecoveryAttempted flags
 *   - SDK Query + AsyncQueue + consumer task
 *
 * Session remains the owner of scrollback, transcript, approvals, and all
 * SessionMessage state.  ProviderEvents are the interface between the two.
 */

import { toolCompleteImages } from "../../tool-images.js";
import type { ResolvedClaudeAccount } from "../../claude-accounts.js";
import type { McpTenant } from "../../mcp/oauth.js";
import {
  forkSession,
  getSessionMessages,
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type PreToolUseHookInput,
  type SubagentStartHookInput,
  type SubagentStopHookInput,
  type McpServerConfig,
  type McpSdkServerConfigWithInstance,
  type SandboxSettings,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { AsyncQueue } from "../../async-queue.js";
import type { AgentIdentityManager } from "../../agent-identity.js";
import type { Store } from "../../store.js";
import {
  buildMemoryMcpServer,
  MEMORY_TOOL_NAMES,
  type MemoryEngine,
} from "../../memory/index.js";
import { BLACKBOARD_MCP_SERVER_NAME } from "../../blackboard/mcp-http.js";
import type { McpHub } from "../../mcp/hub.js";
import type { McpServerView } from "../../mcp/registry.js";
import { oauthServersForClaude } from "./oauth-bridge.js";
import { mcpToolPrefix, resolveEnvMap } from "../../mcp/types.js";
import type { CompressionRegistry } from "../../compress/index.js";
import { FLEET_TOOL_NAMES } from "../../fleet.js";
import { LOOP_MCP_SERVER_NAME, LOOP_REPORT_TOOL_FQ } from "../../loops/tools.js";
import type { PullRequestHandler } from "../../sandbox/pull-request-tools.js";
import { buildSandboxMcpServer, REQUEST_DIRECTORY_TOOL_FQ, type RequestDirectoryInput, SANDBOX_MCP_SERVER_NAME } from "../../sandbox/request-directory.js";
import { rewriteBashToolInput } from "../../compress/index.js";
import { type CodeoidConfig, getConfigDir } from "../../../config.js";
import { assessShellCommandSync } from "../../risk/shell-risk.js";
import { heldWriteOf, heldWriteReason } from "../../held-writes.js";
import { secretPathVerdict } from "../../secret-paths.js";
import { FOREIGN_AGENT_DENY, FOREIGN_TASK_STOP_DENY, FORK_TEAMMATE_DENY } from "../../fork-isolation.js";
import { isShellTool, runsNoCommand, shellCallOf } from "../../shell/tool-call.js";
import { type AuthContext, EFFORT_LEVELS, type EffortLevel, SYSTEM_IDENTITY } from "../../../protocol/types.js";
import type {
  BackendMcpServerState,
  SessionProvider,
  ModelInfo,
  NativeContinuationRequest,
  NativeContinuationResult,
  NormalizedTurnResult,
  ProviderEvent,
  SessionScopedEvent,
  TurnOpts,
  TurnRun,
  CatalogEntry,
  UiResponse,
} from "../interface.js";
import { clearInheritedRemoteAgents, removeClaudeSession, removeForkedSession, toClaudeSessionEntries, writeClaudeSession } from "./native-history.js";
import { BUDGET_STOP_MESSAGE, isBackgroundLifecycleEvent } from "../interface.js";
import { isUngrantableSkillCommand, redactCommand } from "../../skill-command.js";
import { renderHistorySeed, type CanonicalTurn, type HistorySeedResult } from "../canonical.js";
import { buildSubprocessEnv, withExtraEnv, withGatewayCredential } from "../env.js";
import { listProcesses } from "../../process-tree.js";
import { CLAUDE_HOME_LAYOUT, preparePrivateHome, withLoginsSynced } from "../../sandbox/backend-home.js";
import { asksUnsandboxed, claudeNativeEnv, claudeSandboxSettings } from "../../sandbox/claude-native.js";
import { HOME_CREDENTIAL_PATHS, programLocations, protectedWriteTargets } from "../../sandbox/policy.js";
import { type BackendHostFiles, hostFileBreachReason, hostFileToolBreach, hostToolBoundsFor } from "../../sandbox/host-file-tools.js";
import { claudeHostFiles, claudeSearchExclusions } from "./host-files.js";
import { resolveClaudeExecutable } from "./executable.js";
import type { SandboxRuntime } from "../../sandbox/session-sandbox.js";
import type { SandboxHandle } from "../../sandbox/types.js";
import type { LLMCallUsage } from "../../context-math.js";
import type { PackSubagent } from "../../pipeline/subagents.js";

/** Map ambient-pack subagents to the Claude Agent SDK's programmatic `agents`
 *  option (keyed by name). Empty → no `agents` key at all. */
/** `{ codeoid_blackboard: … }` when a mount is present, else `{}`. Split out so
 *  the spread never introduces an `undefined`-valued key. */
function blackboardServerEntry(
  mount: { url: string; token: string } | undefined,
): Record<string, McpServerConfig> {
  if (!mount) return {};
  return {
    [BLACKBOARD_MCP_SERVER_NAME]: {
      type: "http",
      url: mount.url,
      headers: { Authorization: `Bearer ${mount.token}` },
    } as unknown as McpServerConfig,
  };
}

function packAgentsOption(
  subs?: readonly PackSubagent[],
): { agents?: Record<string, { description: string; prompt: string; tools?: string[] }> } {
  if (!subs || subs.length === 0) return {};
  // Null-proto map: subagent names are pack DATA (validated at parse, but keyed
  // here regardless) — a plain `{}` would let a `__proto__` key hit the
  // prototype setter. Object.create(null) has no such trap.
  const agents: Record<string, { description: string; prompt: string; tools?: string[] }> = Object.create(null);
  for (const a of subs) {
    agents[a.name] = { description: a.description, prompt: a.prompt, ...(a.tools ? { tools: a.tools } : {}) };
  }
  return { agents };
}

/**
 * Session-scoped skill plugins (docs/pack-loading.md §3a) → the SDK's `plugins`
 * option. Each dir is a Claude-Code-plugin-shaped tree (`.claude-plugin/
 * plugin.json` + `skills/`) that PackService synthesizes for a trusted pack's
 * registry under `pipeline.skillScope: "session"`. Loading it here — instead of
 * symlinking into `~/.claude/skills` — is what keeps a methodology's skills
 * inside codeoid sessions and out of every other Claude Code session on the
 * machine. Plugin skills resolve both bare (`/spec`) and namespaced
 * (`/<registry>:spec`), so pack `command:` values need no rewrite.
 */
export function packPluginsOption(dirs?: readonly string[]): { plugins?: { type: "local"; path: string }[] } {
  if (!dirs || dirs.length === 0) return {};
  return { plugins: dirs.map((path) => ({ type: "local" as const, path })) };
}

// ── Initialisation options ────────────────────────────────────────────────────

/** The SDK's session-file functions native continuation uses; injectable for tests. */
export interface ClaudeNativeSdk {
  forkSession(sessionId: string, opts: { upToMessageId: string; dir?: string }): Promise<{ sessionId: string }>;
  getSessionMessages(sessionId: string, opts?: { dir?: string }): Promise<ReadonlyArray<{ uuid: string }>>;
}

export interface ClaudeProviderInit {
  /**
   * The Claude account this session runs on, resolved per query
   * (claude-accounts.ts). `null` = the daemon's own environment. Read each
   * time the query loop is (re)built; a changed fingerprint rebuilds it, so a
   * switch takes effect on the next turn and RESUMES the same backing session.
   */
  resolveAccount?: () => ResolvedClaudeAccount | null;
  /** Caller env for the CLI child process (ProviderSessionInit.extraEnv), merged last via withExtraEnv. */
  extraEnv?: Readonly<Record<string, string>>;
  /** Where this session began, when it is a fork (ProviderSessionInit.forkBoundary); read per query. */
  forkBoundary?: () => string | undefined;
  /** An agent id that is a fork's parent's (ProviderSessionInit.isForeignAgent): its every tool call is denied. */
  isForeignAgent?: (agentId: string) => boolean;
  /** A task id that is a fork's parent's (ProviderSessionInit.isForeignTask). */
  isForeignTask?: (taskId: string) => boolean;
  /** This session is a fork (ProviderSessionInit.isFork). */
  isFork?: () => boolean;
  /** A task id that is this session's own (ProviderSessionInit.isOwnTask): on a fork, all a stop-task call may name. */
  isOwnTask?: (taskId: string) => boolean;
  /** A foreign agent's tool call was denied (ProviderSessionInit.onForeignAgentDenied). */
  onForeignAgentDenied?: (agentId: string, toolName: string) => void;
  /** The session is in autonomous mode now (ProviderSessionInit.isAutonomous); absent: treated as so. */
  isAutonomous?: () => boolean;
  /** The workstream fence's refusal of a call (ProviderSessionInit.workstreamFenceRefusal). */
  workstreamFenceRefusal?: (toolName: string, input: unknown, cwd: string | null | undefined) => string | null;
  /** A saved deny rule's refusal of a call (ProviderSessionInit.approvalRuleRefusal). */
  approvalRuleRefusal?: (toolName: string, input: unknown, cwd: string | null | undefined) => string | null;
  /** The session's OS sandbox while on (ProviderSessionInit.sandbox, #448). */
  sandbox?: () => SandboxRuntime | null;
  /** codeoid session id — used as the initial backing id and for audit/logging. */
  sessionId: string;
  /** Test seam for native continuation (#387); defaults to the real SDK. */
  nativeSdk?: ClaudeNativeSdk;
  /** Persisted backing id from Store, or the session id itself on first run. */
  initialBackingId: string;
  /** Tenant-scoped memory workspace id (computed once by Session). Used to bind
   * the memory MCP server so recall/timeline read the SAME scope episodes are
   * written under. */
  workspaceId: string;
  /** The session's tenant — whose credentials an OAuth MCP server uses. */
  tenant?: McpTenant;
  store: Store;
  identityManager?: AgentIdentityManager;
  /** Codeoid memory engine — injected as an MCP server. */
  memory?: MemoryEngine;
  /** codeoid_loop MCP server — loop worker sessions only. `loop_report` records
   *  a request for verification and decides nothing, so it runs unprompted. */
  loop?: McpSdkServerConfigWithInstance;
  /** codeoid_fleet MCP server — conductor sessions only (read-only fleet view). */
  fleet?: McpSdkServerConfigWithInstance;
  /**
   * Role-scoped goal-blackboard mount, resolved LAZILY.
   *
   * A getter rather than a value because the orchestrator's own mount is
   * scoped to a goal id that IS its session id — so it cannot exist until
   * after the Session is constructed. Providers read it when they build their
   * server list (per turn for claude), by which time it is set.
   */
  blackboardMcp?: () => { url: string; token: string } | undefined;
  /** The sandbox's `request_directory`, decided by the session (sandbox/request-directory.ts): mounted in-process. */
  requestDirectory?: (input: RequestDirectoryInput) => Promise<string>;
  /** The session's handler for the pull request tools (sandbox/pull-request-tools.ts); undefined: it has no remote to open one on. Asked at each build. */
  pullRequests?: () => PullRequestHandler | undefined;
  /** Cross-backend MCP registry — external servers are mounted natively on the
   *  SDK (claude owns its own MCP client); approval flows through canUseTool. */
  mcpRegistry?: McpServerView;
  /** The daemon-owned MCP client — what an OAuth registry server is called
   *  through, as the session's tenant (#390). */
  mcpHub?: McpHub;
  /** Test seam: the user's own Claude-config servers for a workdir (default:
   *  read from ~/.claude.json). */
  userMcpServers?: (workdir: string) => Record<string, McpServerConfig>;
  config?: CodeoidConfig;
  compressionRegistry?: CompressionRegistry;
  /** Called once per session with the live model catalog. */
  onModels?: (models: ReadonlyArray<CatalogEntry>) => void;
  /**
   * Called when the backing Claude Code session is missing (i.e. the SDK
   * throws "No conversation found with session ID").  Session must enqueue
   * the re-send through #sendChain so recovery is serialized with normal sends.
   */
  onRecoveryNeeded?: (content: string) => void;
}

/**
 * Events safe to replay into a LATER turn when they can't be delivered now.
 *
 * Both are addressed by an id the Session tracks (`agentId`, `sdkToolUseId`)
 * and both handlers no-op on an unknown id, so arriving late is harmless —
 * whereas losing them leaves a dangling sub-agent (with a live delegated token)
 * or a tool stuck "running". Deliberately excludes `turn_done` (a stale one
 * would end the next turn the moment it starts) and streamed text (it would
 * corrupt the next turn's transcript).
 */
/**
 * Events that mean the MAIN agent is running — the first of these arriving
 * with no turn open is the start of a turn the CLI began on its own. Sub-agent
 * output is excluded: it carries its parent tool call (text/thinking), is not
 * primary (llm_call), or names its agent (tool_start).
 */
export function opensAdoptedTurn(event: ProviderEvent): boolean {
  switch (event.type) {
    case "mcp_init": // the SDK's per-query init: a new model turn is starting
      return true;
    case "text_delta":
    case "text_done":
    case "thinking_delta":
    case "thinking_done":
      return (event.parentToolUseId ?? null) === null;
    case "llm_call":
      return event.isPrimary === true;
    case "tool_start":
      return event.sdkAgentId === undefined;
    default:
      return false;
  }
}

export const CARRYOVER_EVENT_TYPES: ReadonlySet<ProviderEvent["type"]> = new Set([
  "subagent_stop",
  "tool_complete",
]);

/** Ceiling on buffered undeliverable events, so a pathological loop can't turn
 *  a delivery failure into unbounded memory growth. */
export const MAX_CARRYOVER_EVENTS = 100;

// ── ClaudeProvider ────────────────────────────────────────────────────────────

export class ClaudeProvider implements SessionProvider {
  /** The Agent SDK runs the permission result's `updatedInput` (see AgentProvider.appliesToolInputRewrite). */
  readonly appliesToolInputRewrite = true;
  readonly id = "claude";
  /** The CLI runs the main agent itself when background work settles (#adoptTurn). */
  readonly continuesAfterBackgroundWork = true;
  readonly displayName = "Claude (Anthropic)";

  // Claude-specific backing-session state
  #claudeCodeSessionId: string;
  /** The backing id the live query's CLI was spawned with (backendProcessIds). */
  #spawnedWithId: string | null = null;
  /** When each foreign agent's refused call was last audited (#shouldAuditForeignDeny). */
  #foreignDenyAudited = new Map<string, number>();
  /** The log said a fork refuses every teammate, its team being unknowable (#teammateVerdict). */
  #teamUnknownLogged = false;
  #hasQueried = false;
  #backingRecoveryAttempted = false;
  #lastPushedContent: string | null = null;
  /** Cross-message carry-over for the translator (see TranslateState) — holds
   * the `<local-command-stderr>` that explains a zero-turn "success". */
  #translateState: TranslateState = { lastLocalCommandStderr: null, primaryModel: null };
  /** Skill commands with an approval prompt in flight — prevents a repeated
   * turn from raising a duplicate prompt for the same command (#233). */
  #pendingSkillApprovals = new Set<string>();
  /** Granted skill-command rules the LIVE query loop was built with. A changed
   * set forces a rebuild (like #builtSystemPromptAppend) so a just-approved
   * command is actually in allowedTools on the retry (#233). */
  #builtSkillAllowRules = "";
  /** Session-scoped skill plugin dirs the LIVE query loop was built with. The
   * SDK fixes `plugins` at query construction, and a pipeline run swaps the pack
   * activation between phases, so a changed set forces a rebuild too. */
  #builtPluginDirs = "";
  /** The registry OAuth servers (and which are signed in, with which sign-in)
   * the LIVE query loop was built with: adopting one, or signing in to or out
   * of it, changes what the query must mount and deny, which the SDK fixes at
   * construction — the next turn rebuilds it (#390). */
  #builtOAuthMcp = "";
  /** Fingerprint of the Claude account the live query loop was started with ("" = daemon env). */
  #builtAccount = "";
  /** The thinking effort the live query loop runs at (#417); "" = the SDK's default. Off is fixed at construction. */
  #builtEffort = "";
  /** The OS sandbox the running query was built with (#448): rebuilt when it changes. */
  #builtSandbox = "";
  /** The sandbox the running query's CLI runs in, when the whole CLI is inside (#448): closed with the query. */
  #sandboxHandle: SandboxHandle | null = null;
  /** Last TurnOpts — the retry after a skill approval rebuilds the loop with
   * these, then re-pushes #lastPushedContent into the SAME turn queue (#233). */
  #lastTurnOpts: TurnOpts | null = null;
  /** One re-send per turn for an UNEXPLAINED zero-turn result. Reset in
   * runTurn() so every new prompt gets its own single attempt, and in
   * resetToNewSession() with the rest of the backing-session state. */
  #zeroTurnRecoveryAttempted = false;
  /** Rendered transcript from seedFromHistory() — prepended to the next prompt. */
  #pendingHistorySeed: string | null = null;

  // Long-running SDK loop (one per codeoid session)
  #query: Query | null = null;
  #abortController: AbortController | null = null;
  #inputQueue: AsyncQueue<SDKUserMessage> | null = null;
  #consumerTask: Promise<void> | null = null;
  /** The systemPromptAppend the LIVE query loop was built with. The SDK fixes
   * the system prompt at query construction, so a changed append (before_turn
   * hook output, refreshed memory index) requires a loop rebuild — see
   * #ensureQueryLoop. */
  #builtSystemPromptAppend = "";
  /** Monotonic loop generation. Bumped on every (re)build so an orphaned
   * consumer from a superseded loop can neither emit stale events into the
   * new loop's turn queue nor close it from its `finally`. */
  #loopGeneration = 0;

  // Long-running event queue — closed only when the SDK loop ends.
  // turn_done events are emitted as regular items; Session decides when to stop.
  #currentTurnQueue: AsyncQueue<ProviderEvent> | null = null;
  /**
   * Exact tool names the SDK auto-approves from `allowedTools`, which means it
   * never calls canUseTool for them. Since canUseTool is this provider's only
   * tool_start emitter, the PreToolUse hook emits on their behalf — consulted
   * there to decide which calls need that, and to guarantee we never
   * double-emit for a tool that does reach the gate.
   */
  #autoApprovedTools = new Set<string>();
  /**
   * The cwd the PreToolUse hook reported for each call, by tool_use_id,
   * until canUseTool takes it: Claude's Bash keeps a `cd` between calls, and
   * the CLI resolves a shell call's relative targets and a Grep or Glob's
   * relative `path` (or its missing one, the search root) from there, so the
   * gate judges them from there too (shell risk, secret-paths.ts).
   * Bounded: a call the CLI allows itself never reaches canUseTool.
   */
  #shellCwds = new Map<string, string>();
  /**
   * What the CLI's file tools must read outside the sandbox (hostReadable,
   * #448 round 8): the dirs its skills' own files are in (the user tier's
   * and the session's plugins', as `additionalDirectories` grants them), and
   * where it saves this session's large tool output for the model to read.
   */
  #skillReadable: string[] = [];
  #toolResultsDir: string | null = null;
  /**
   * What the CLI's own file tools keep outside a native sandbox as context
   * (hostFiles, #448 round 9, host-files.ts): its memory, plans, task
   * output; its user-tier agents, commands, rules; and the hidden paths this
   * query's Read deny rules leave out of its searches. Set per query.
   */
  #hostFiles: BackendHostFiles = {};
  /** The Read deny rules this query was built with (an autonomous one's: claudeSearchExclusions). */
  #builtSearchDeny = "";
  /** Id-keyed lifecycle events that arrived with no live queue, replayed into
   *  the next turn. See #handleUndeliverable. */
  #carryover: ProviderEvent[] = [];
  /** Dedupe keys for the undeliverable-event log, so a persistent loss reports
   *  once per loop generation instead of once per event. */
  #undeliverableLogged = new Set<string>();

  /**
   * Mutable callback — Session updates this before each runTurn() call to
   * capture the current sender for recovery error handling.
   */
  onRecoveryNeeded: ((content: string) => void) | undefined;
  /** Session-lifetime listener — see SessionProvider.onSessionEvent. */
  onSessionEvent: ((event: SessionScopedEvent) => void) | undefined;

  // Per-turn mutable canUseTool + sender — updated on each runTurn()
  #currentCanUseTool: TurnOpts["canUseTool"] | null = null;
  /** Session's dialog gate, captured per turn — skill-command approval uses
   * this rather than canUseTool so the autonomous auto-approve path cannot
   * swallow it (#233). */
  #currentRequestUserInput: TurnOpts["requestUserInput"] | null = null;
  #currentSender: AuthContext | null = null;

  #init: ClaudeProviderInit;
  /** The last note about which CLI runs (executable.ts) the session was shown: each one once. */
  #executableNote: string | null = null;
  #pendingExecutableNote: string | null = null;

  /** Show the pending note about which CLI runs, in the live turn. */
  #flushExecutableNote(): void {
    const note = this.#pendingExecutableNote;
    if (!note || !this.#currentTurnQueue) return;
    this.#pendingExecutableNote = null;
    this.#emit({ type: "custom_message", role: "info", content: note });
  }

  constructor(init: ClaudeProviderInit) {
    this.#claudeCodeSessionId = init.initialBackingId;
    this.#init = init;
  }

  // ── Public accessors ──────────────────────────────────────────────────────

  get backingSessionId(): string { return this.#claudeCodeSessionId; }
  get queuedMessages(): number { return this.#inputQueue?.size ?? 0; }
  get hasQueried(): boolean { return this.#hasQueried; }

  setHasQueried(value: boolean): void {
    this.#hasQueried = value;
  }

  /**
   * Called by Session.#rotate() — mints a new backing session id so the next
   * runTurn() creates a fresh Claude Code session rather than resuming.
   */
  resetToNewSession(newBackingId: string): void {
    // A fresh backing session starts from nothing: a seed queued for the
    // previous one (a backend switch, a rewind) must not ride along (#355).
    this.#pendingHistorySeed = null;
    this.#claudeCodeSessionId = newBackingId;
    this.#hasQueried = false;
    // A turn anchor belongs to the session it was seen in.
    this.#translateState.lastChainUuid = null;
    // NOT #backingRecoveryAttempted: recovery itself resets the backing (and
    // may adopt a native one) before retrying, and must not re-arm on the way.
    // It clears once a turn on the new backing succeeds (#emit).
    this.#zeroTurnRecoveryAttempted = false;
    this.#lastPushedContent = null;
  }

  // ── AgentProvider interface ───────────────────────────────────────────────

  /**
   * Start (or reuse) the long-running SDK loop, push the user message, and
   * return a per-turn event stream that closes on turn_done.
   */
  runTurn(opts: TurnOpts): TurnRun {
    this.#currentCanUseTool = opts.canUseTool;
    this.#currentRequestUserInput = opts.requestUserInput ?? null;
    this.#currentSender = opts.sender ?? null;
    this.#lastTurnOpts = opts;
    // A genuinely new prompt earns its own single recovery attempt.
    this.#zeroTurnRecoveryAttempted = false;

    this.#ensureQueryLoop(opts);

    // Close any stale turn queue from a previous turn that didn't end cleanly.
    this.#currentTurnQueue?.close();
    const turnQueue = new AsyncQueue<ProviderEvent>();
    this.#currentTurnQueue = turnQueue;
    this.#flushExecutableNote();

    // Replay lifecycle events that arrived while no queue was live — a
    // SubagentStop hook resolving after the previous turn ended, a trailing
    // tool_result. Their handlers are id-keyed and idempotent, so a duplicate
    // costs nothing; losing them is what left sub-agents dangling and tools
    // stuck "running" for the rest of the session.
    if (this.#carryover.length > 0) {
      const replay = this.#carryover;
      this.#carryover = [];
      console.error(
        `[claude-provider ${this.#claudeCodeSessionId.slice(0, 8)}] replaying ${replay.length} carried-over event(s) into the new turn`,
      );
      for (const ev of replay) {
        try {
          turnQueue.push(ev);
        } catch {
          // A brand-new queue should never reject; if it somehow does, the
          // boundary sweep is still the backstop.
          break;
        }
      }
    }

    let userMessage = opts.userMessage;
    if (this.#pendingHistorySeed && userMessage) {
      // Post-switch seeding: this fresh Claude Code session has never seen
      // the conversation — carry it in as a transcript block ahead of the
      // first prompt (same mechanism as rotation's task anchor).
      userMessage = `${this.#pendingHistorySeed}\n\n${userMessage}`;
      this.#pendingHistorySeed = null;
    }
    if (userMessage) {
      this.#pushSDKMessage(userMessage, "later");
    }
    return this.#makeTurnRun(turnQueue);
  }

  /**
   * Stop background tasks through the SDK; each emits a `stopped` settle.
   * Resolves to the ids whose stop failed. With no query there is no CLI, and
   * so nothing running to stop. A task the CLI says isn't running (it just
   * finished, or is already gone) is stopped as far as anyone can tell, so
   * it isn't a failure.
   */
  async stopBackgroundTasks(taskIds: readonly string[]): Promise<string[]> {
    const q = this.#query;
    if (!q) return [];
    const failed: string[] = [];
    for (const id of taskIds) {
      try {
        await q.stopTask(id);
      } catch (err) {
        if (isTaskNotRunningError(err)) continue;
        failed.push(id);
        console.error(
          `[claude-provider ${this.#claudeCodeSessionId.slice(0, 8)}] stopTask ${id} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return failed;
  }

  /**
   * A fork's refusal of its parent's work (fork-isolation.ts), or null for a
   * call that isn't: one of the parent's agents (the session's denied ids,
   * or a teammate of another team) running a tool; or a stop-task call that
   * names anything but one of the fork's own tasks or teammates (stopping a
   * cloud agent archives the cloud session the parent shares). Run first in
   * the PreToolUse hook, and again in canUseTool as a second layer.
   *
   * Fail-closed: the verdict is reached first, and if reaching it throws the
   * call is refused. The audit and the session's note run after, and a throw
   * in either still refuses. The audit row is rate-limited per agent (the
   * first refusal, then one a minute), so an agent retrying in a loop can't
   * flood the log.
   */
  #refuseForeignCall(input: ForeignCallInput): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } } | null {
    let reason: string | null;
    try {
      reason = this.#foreignCallVerdict(input);
    } catch (err) {
      console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] deciding whether a call is the parent's failed, refusing it: ${err instanceof Error ? err.message : String(err)}`);
      reason = FOREIGN_AGENT_DENY;
    }
    if (reason === null) return null;
    const agent = input.agent_id ?? "main";
    try {
      if (this.#shouldAuditForeignDeny(agent)) {
        this.#init.store.audit(SYSTEM_IDENTITY.sub, "session.foreign_agent_deny", this.#init.sessionId, `tool=${String(input.tool_name).slice(0, 120)} agent=${agent.slice(0, 130)}`);
      }
    } catch (err) {
      console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] auditing a refused call of the parent's failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // A row for the parent's agent; not for one of the fork's refused a stop.
      if (input.agent_id && reason === FOREIGN_AGENT_DENY) this.#init.onForeignAgentDenied?.(input.agent_id, String(input.tool_name));
    } catch (err) {
      console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] noting a refused call of the parent's failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } };
  }

  /** SessionProvider.foreignCallRefusal: #refuseForeignCall on a call Session rewrote (audited and noted the same way). */
  /**
   * Where the CLI saves this session's large tool output for the model to
   * Read (`<project dir>/<session id>/tool-results`, beside the transcript
   * the hook names), noted from each call's hook input.
   */
  #noteToolResultsDir(input: PreToolUseHookInput): void {
    const transcript = (input as { transcript_path?: unknown }).transcript_path;
    const id = (input as { session_id?: unknown }).session_id;
    if (typeof transcript !== "string" || !isAbsolute(transcript) || typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id)) return;
    if (transcript.slice(transcript.lastIndexOf("/") + 1) !== `${id}.jsonl`) return;
    this.#toolResultsDir = join(dirname(transcript), id, "tool-results");
  }

  hostReadable(): readonly string[] {
    return [...this.#skillReadable, ...(this.#toolResultsDir ? [this.#toolResultsDir] : [])];
  }

  hostFiles(): BackendHostFiles {
    return this.#hostFiles;
  }

  foreignCallRefusal(toolName: string, input: unknown, agentId: string | undefined): string | null {
    return this.#refuseForeignCall({ tool_name: toolName, tool_input: input, ...(agentId ? { agent_id: agentId } : {}) })?.hookSpecificOutput.permissionDecisionReason ?? null;
  }

  /** Why a call is the parent's work, or null (#refuseForeignCall). May throw. */
  #foreignCallVerdict(input: ForeignCallInput): string | null {
    const init = this.#init;
    const agent = input.agent_id;
    if (agent) {
      if (init.isForeignAgent?.(agent)) return FOREIGN_AGENT_DENY;
      const teammate = this.#teammateVerdict(agent);
      if (teammate) return teammate;
    }
    // An allowlist on a fork: the CLI's TaskStop takes a task id, an agent
    // id or a name (a teammate's, a named background agent's), so anything
    // not known to be the fork's own could be the parent's.
    if (STOP_TASK_TOOLS.has(input.tool_name) && init.isFork?.() === true) {
      const target = stopTaskTarget(input.tool_input);
      const own = target !== undefined && (target.includes("@") ? this.#teammateVerdict(target) === null : init.isOwnTask?.(target) === true);
      if (!own) return FOREIGN_TASK_STOP_DENY;
    }
    return null;
  }

  /**
   * On a fork, a teammate's (`name@team`) refusal, or null for one of the
   * fork's own team. Best effort, and likely inert under the SDK (the CLI
   * doesn't set up teams in non-interactive mode; fork-isolation.ts). The
   * CLI's default team for a session is named after its id
   * (`session-<first 8>`), so any other team is the parent's. With
   * CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME set the team is that name in parent
   * and fork alike, so no teammate can be told to be the fork's: all are
   * refused.
   */
  #teammateVerdict(agentId: string): string | null {
    if (!agentId.includes("@") || this.#init.isFork?.() !== true) return null;
    if (process.env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME) {
      if (!this.#teamUnknownLogged) {
        this.#teamUnknownLogged = true;
        console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME is set, so this fork's team can't be told from its parent's: every teammate is refused here`);
      }
      return FORK_TEAMMATE_DENY;
    }
    const at = agentId.lastIndexOf("@");
    return at > 0 && agentId.slice(at + 1) === this.#ownTeamName() ? null : FOREIGN_AGENT_DENY;
  }

  /** The CLI's default name for this session's team (#teammateVerdict). */
  #ownTeamName(): string {
    return `session-${(this.#spawnedWithId ?? this.#claudeCodeSessionId).slice(0, 8)}`;
  }

  /** The first refused call of an agent is audited, then at most one a minute (bounded). */
  #shouldAuditForeignDeny(agent: string): boolean {
    const now = Date.now();
    const last = this.#foreignDenyAudited.get(agent);
    if (last !== undefined && now - last < FOREIGN_DENY_AUDIT_INTERVAL_MS) return false;
    this.#foreignDenyAudited.delete(agent);
    this.#foreignDenyAudited.set(agent, now);
    if (this.#foreignDenyAudited.size > 1024) this.#foreignDenyAudited.delete(this.#foreignDenyAudited.keys().next().value!);
    return true;
  }

  /**
   * The PreToolUse hook's secret-path decision (secret-paths.ts), or null
   * for a call the rule doesn't cover. Fail-closed, as #refuseForeignCall
   * is: a throw reaching the verdict denies the call, since the CLI takes a
   * hook that throws as having no opinion and would run it. The audit has
   * its own try, and the verdict is returned whatever it does.
   */
  #secretPathDecision(
    input: PreToolUseHookInput,
    workdir: string,
  ): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny" | "ask"; permissionDecisionReason: string } } | null {
    const tag = `[claude-provider ${this.#init.sessionId.slice(0, 8)}]`;
    let action: "deny" | "ask";
    let reason: string;
    try {
      // A relative path (a Grep or Glob's `path`, or none: the search root) is the CLI's persisted cwd's.
      const secret = secretPathVerdict(input.tool_name, input.tool_input, { workdir, configDir: getConfigDir(), cwd: hookShellCwd(input) });
      if (!secret) return null;
      action = secret.action;
      reason =
        secret.action === "deny"
          ? `${secret.path} holds credentials — agents can't read it. Manage it through codeoid instead.`
          : `${secret.path} contains credential files — this search needs the owner's approval.`;
    } catch (err) {
      console.error(`${tag} checking a call against the credential paths failed, refusing it: ${err instanceof Error ? err.message : String(err)}`);
      action = "deny";
      reason = "codeoid couldn't check this call against the paths that hold credentials, so it was refused.";
    }
    if (action === "deny") {
      try {
        this.#init.store.audit(this.#currentSender?.sub ?? "unknown", "session.secret_path_deny", this.#init.sessionId, `tool=${input.tool_name}`);
      } catch (err) {
        console.error(`${tag} auditing a refused credential-path call failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: action, permissionDecisionReason: reason } };
  }

  /**
   * The PreToolUse hook's shell-risk decision (#431), or null for a call that
   * isn't a shell command or that the rule lets the CLI decide. A risky
   * command, one the parser can't read, or one naming a credential file is
   * handed to canUseTool (`ask`); one reading a credential file is refused.
   * Fail-closed, as #secretPathDecision is: a throw asks.
   */
  /** Keep the cwd the hook reports for a call, for canUseTool (#shellCwds). */
  #rememberShellCwd(input: PreToolUseHookInput): void {
    const cwd = hookShellCwd(input);
    if (!cwd || !input.tool_use_id) return;
    this.#shellCwds.set(input.tool_use_id, cwd);
    if (this.#shellCwds.size > 256) this.#shellCwds.delete(this.#shellCwds.keys().next().value!);
  }

  #shellRiskDecision(
    input: PreToolUseHookInput,
    workdir: string,
  ): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny" | "ask"; permissionDecisionReason: string } } | null {
    const tag = `[claude-provider ${this.#init.sessionId.slice(0, 8)}]`;
    let action: "deny" | "ask";
    let reason: string;
    try {
      const shell = shellCallOf(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      if (!shell && isShellTool(input.tool_name) && !runsNoCommand(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>)) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask", permissionDecisionReason: "unknown risk: the shell command in the request can't be read" } };
      }
      if (!shell) return null;
      const risk = assessShellCommandSync(shell.command, {
        cwd: resolvePath(hookShellCwd(input) ?? workdir, shell.cwd ?? "."),
        workdir,
        configDir: getConfigDir(),
      });
      if (risk.secret?.action === "deny") {
        action = "deny";
        reason = `${risk.secret.path} holds credentials — agents can't read it. Manage it through codeoid instead.`;
      } else if (risk.level === "high" || risk.level === "unknown" || risk.secret) {
        action = "ask";
        reason = `${risk.level} risk: ${risk.reasons[0] ?? "a credential directory"}`;
      } else {
        return null;
      }
    } catch (err) {
      console.error(`${tag} judging a shell command's risk failed, asking the owner: ${err instanceof Error ? err.message : String(err)}`);
      action = "ask";
      reason = "codeoid couldn't judge this shell command's risk, so it needs the owner's approval.";
    }
    if (action === "deny") {
      try {
        this.#init.store.audit(this.#currentSender?.sub ?? "unknown", "session.secret_path_deny", this.#init.sessionId, `tool=${input.tool_name}`);
      } catch (err) {
        console.error(`${tag} auditing a refused credential-path call failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: action, permissionDecisionReason: reason } };
  }

  /** The TurnRun handle over one turn queue — shared by prompted and adopted turns. */
  #makeTurnRun(turnQueue: AsyncQueue<ProviderEvent>): TurnRun {
    return {
      events: turnQueue,
      interrupt: async () => {
        const q = this.#query;
        if (q) {
          try {
            await q.interrupt();
            return;
          } catch {
            // fall through to hard abort
          }
        }
        this.#abortController?.abort();
        this.#inputQueue?.close();
        // The hard abort kills the CLI and its background tasks. The loop's
        // own finally announces that — unless a new turn rebuilds the loop
        // first and its generation bump silences the old finally. Say it now.
        this.onSessionEvent?.({ type: "background_tasks", tasks: [] });
      },
      pushMidTurn: (content, priority) => {
        // A "later" mid-turn injection is meant to MERGE into the running turn
        // (no new query); "now"/"next" should query. Only the primary prompt
        // (above, via the default) always queries.
        //
        // NOTE for callers: only the querying variants produce an additional
        // turn_done. Session mirrors this when deciding whether to expect an
        // intermediate turn boundary — counting a "later" push there makes it
        // swallow the turn's terminal turn_done and hang at "thinking".
        this.#pushSDKMessage(content, priority, priority !== "later");
      },
      endTurn: () => {
        // The consumer for THIS turn has stopped reading. Close its queue so a
        // late event surfaces through #handleUndeliverable (logged, and buffered
        // if it's id-keyed) instead of being pushed into a queue nobody drains.
        // Generation/identity guarded: a rebuilt loop or a newer turn may
        // already own #currentTurnQueue, and closing that would kill a live turn.
        if (this.#currentTurnQueue === turnQueue) {
          this.#currentTurnQueue.close();
          this.#currentTurnQueue = null;
        }
      },
    };
  }

  /**
   * Provider switch seeding: render the canonical history once and prepend
   * it to the first post-switch prompt (the SDK offers no native history
   * injection). Empty history is a no-op.
   */
  seedFromHistory(history: readonly CanonicalTurn[], opts?: { maxChars?: number }): HistorySeedResult {
    const seed = renderHistorySeed(history, { maxChars: opts?.maxChars });
    this.#pendingHistorySeed = seed.text.length > 0 ? seed.text : null;
    return seed;
  }

  /**
   * VWS transport: prepend a strategy-built block (the compact session map) to
   * the next prompt — the same channel seedFromHistory uses. The session picks
   * transcript vs session-map; the provider just stashes the block.
   */
  seedText(block: string): void {
    this.#pendingHistorySeed = block.length > 0 ? block : null;
  }

  /**
   * Redial an MCP server through the live query (#389). The CLI connects its
   * servers once, when the query starts; one that failed then stays failed
   * until this is called (or the loop is rebuilt).
   */
  async reconnectMcpServer(name: string): Promise<BackendMcpServerState | null> {
    const q = this.#query;
    if (!q) return null;
    // A server codeoid signs in to now (#390), at the URL this query still
    // connects as the CLI's own copy (built before it was adopted): redialing
    // that copy would only hit its sign-in again. The next query mounts
    // codeoid's copy instead. Decided by URL — the same name elsewhere is not
    // codeoid's.
    const owned = new Set(
      (this.#init.mcpRegistry?.oauthFor("claude") ?? []).flatMap((s) => (s.transport.kind === "http" ? [s.transport.url] : [])),
    );
    if (owned.size > 0) {
      const current = await q.mcpServerStatus().then((all) => all.find((x) => x.name === name), () => undefined);
      const url = (current?.config as { url?: unknown } | undefined)?.url;
      if (current && typeof url === "string" && owned.has(url)) {
        return { status: current.status, tools: [], codeoidOwned: true };
      }
    }
    let failure: string | undefined;
    try {
      await q.reconnectMcpServer(name);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    try {
      const s = (await q.mcpServerStatus()).find((x) => x.name === name);
      if (!s) return { status: "failed", tools: [], error: failure ?? `this session has no MCP server named "${name}"` };
      const error = s.error ?? (s.status === "connected" ? undefined : failure);
      // The backend's account of where the server came from, not its name.
      const connector = s.source === "claudeai" || s.scope === "claudeai" || s.config?.type === "claudeai-proxy";
      return {
        status: s.status,
        tools: (s.tools ?? []).map((t) => `mcp__${mcpToolPrefix(name)}__${t.name}`),
        ...(error ? { error } : {}),
        ...(connector ? { connector: true } : {}),
      };
    } catch (err) {
      return { status: "failed", tools: [], error: failure ?? (err instanceof Error ? err.message : String(err)) };
    }
  }

  /**
   * Continue a conversation natively (#387). Same backend with a recorded
   * fork point: fork Claude's own session there — nothing is lost, reasoning
   * included. Otherwise: write codeoid's history as a Claude session and
   * resume it, so tool calls arrive as real tool_use/tool_result blocks.
   *
   * A written session is read back with the SDK's own reader before it is
   * used; anything short of an exact read-back is removed and reported as
   * null, so the session falls back to the transcript seed rather than
   * resuming something Claude may misread.
   */
  async continueNatively(req: NativeContinuationRequest): Promise<NativeContinuationResult | null> {
    const sdk = this.#init.nativeSdk ?? { forkSession, getSessionMessages };
    const tag = `[claude-provider ${this.#init.sessionId.slice(0, 8)}]`;
    if (req.forkFrom) {
      const source = req.forkFrom.backingId;
      const cwds = [req.workdir, ...(req.forkFrom.dir ? [req.forkFrom.dir] : [])];
      let forked: string | undefined;
      try {
        // With the source's project dir, the SDK looks there only, never across
        // every project on the machine.
        const { sessionId } = await sdk.forkSession(source, {
          upToMessageId: req.forkFrom.ref,
          ...(req.forkFrom.dir ? { dir: req.forkFrom.dir } : {}),
        });
        forked = sessionId;
        // Read it back the way the CLI will look for it (any project dir):
        // adopting a session resume can't find would lose the conversation.
        const read = await sdk.getSessionMessages(sessionId);
        if (read.length === 0) throw new Error(`the forked session ${sessionId.slice(0, 8)} reads back empty`);
        // A fork: the parent's cloud agents must not come back with the copy
        // (fork-isolation.ts). Before the first resume, which is what reads them.
        const boundary = this.#init.forkBoundary?.();
        if (boundary) {
          const removed = await clearInheritedRemoteAgents(sessionId, {
            sourceSessionId: source,
            cwds,
            boundaryMs: Date.parse(boundary),
            isForeign: (taskId) => this.#init.isForeignTask?.(taskId) === true,
          });
          if (removed.length > 0) console.error(`${tag} cleared ${removed.length} cloud agent registration(s) the fork inherited`);
        }
        this.#adoptBacking(sessionId);
        return { via: "fork", backingId: sessionId };
      } catch (err) {
        // The source session may be gone (cleaned up, another machine): build it instead.
        console.error(`${tag} native fork of ${source.slice(0, 8)} failed, building history instead: ${err instanceof Error ? err.message : String(err)}`);
        // A copy made and then refused (it couldn't be cleared): nobody resumes it, so it goes.
        if (forked) {
          await removeForkedSession(forked, { sourceSessionId: source, cwds }).catch((e: unknown) => {
            console.error(`${tag} removing the abandoned fork ${forked!.slice(0, 8)} failed: ${e instanceof Error ? e.message : String(e)}`);
          });
        }
      }
    }
    if (req.history.length === 0 || req.allowHistory === false) return null;
    const id = randomUUID();
    const { entries, truncation } = toClaudeSessionEntries(req.history, { sessionId: id, cwd: req.workdir, maxChars: req.maxChars });
    if (entries.length === 0) return null;
    const path = await writeClaudeSession(entries, { sessionId: id, cwd: req.workdir });
    try {
      const read = await sdk.getSessionMessages(id, { dir: req.workdir });
      if (read.length !== entries.length || read.at(-1)?.uuid !== entries.at(-1)!.uuid) {
        throw new Error(`the SDK read back ${read.length} of ${entries.length} entries`);
      }
    } catch (err) {
      await removeClaudeSession(path).catch(() => {});
      console.error(`${tag} native history didn't verify, using the transcript: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    this.#adoptBacking(id);
    return { via: "history", backingId: id, ...(truncation.omittedTurns > 0 || truncation.newestTurnSliced ? { truncation } : {}) };
  }

  /** Make `id` this provider's backing session, resumed (not created) on the next turn. */
  #adoptBacking(id: string): void {
    this.resetToNewSession(id);
    this.#hasQueried = true;
  }

  /**
   * Claude has the memory recall tools (recall/recall_file/timeline/get_episode)
   * mounted via the in-process MCP server whenever the session has memory, so it
   * can page the verbatim store on demand — the precondition the Verbatim
   * Working Set strategy checks before seeding a compact map instead of a
   * transcript.
   */
  get supportsMemoryTools(): boolean {
    return this.#init.memory != null;
  }

  async listModels(): Promise<ModelInfo[]> {
    if (!this.#query) return [];
    try {
      const models = await this.#query.supportedModels();
      return models.map((m) => ({
        id: m.value,
        displayName: m.displayName,
        description: m.description,
      }));
    } catch {
      return [];
    }
  }

  /**
   * A new thinking effort on the running query, live (#417) — except to or
   * from Off, which the SDK fixes when the query is built, and back to the
   * default: the SDK's live "no level" is the model's default, not the user's
   * own Claude settings, which only a fresh query reads. Those rebuild the
   * query before the next turn (it resumes the same conversation).
   */
  async applyEffort(effort: EffortLevel | null): Promise<boolean> {
    const query$ = this.#query;
    if (!query$ || !this.#consumerTask || effort === null || effort === "off" || this.#builtEffort === "off") return false;
    await query$.applyFlagSettings({ effortLevel: claudeEffort(effort) });
    this.#builtEffort = effort;
    // A retry or recovery later in this turn rebuilds from these: at the new effort.
    if (this.#lastTurnOpts) this.#lastTurnOpts = { ...this.#lastTurnOpts, effort };
    return true;
  }

  async dispose(): Promise<void> {
    await this.teardown();
  }

  /**
   * The Claude Code CLI this provider's query runs in. The SDK spawns it
   * (spawnClaudeCodeProcess is not used: replacing the SDK's spawn would drop
   * its stderr diagnostics), so it is found as a direct child of this process
   * whose argv names this provider's backing session as an exact token
   * (argvNamesSession — ids are UUIDs, unique per session).
   */
  async backendProcessIds(): Promise<number[]> {
    if (!this.#query) return [];
    const id = this.#spawnedWithId ?? this.#claudeCodeSessionId;
    return (await listProcesses()).filter((p) => p.ppid === process.pid && argvNamesSession(p.args, id)).map((p) => p.pid);
  }

  async teardown(): Promise<void> {
    this.#inputQueue?.close();
    this.#abortController?.abort();
    if (this.#consumerTask) {
      try { await this.#consumerTask; } catch { /* consumer handles its own errors */ }
    }
    // The CLI's sandbox, when the whole CLI ran inside one (#448).
    void this.#sandboxHandle?.close();
    this.#sandboxHandle = null;
    this.#currentTurnQueue?.close();
    this.#currentTurnQueue = null;
    this.#inputQueue = null;
    this.#consumerTask = null;
    this.#query = null;
    this.#abortController = null;
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  #pushSDKMessage(content: string, priority: "now" | "next" | "later", shouldQuery = true): void {
    if (!this.#inputQueue) {
      console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] push without active queue — dropping`);
      return;
    }
    const msg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.#claudeCodeSessionId,
      priority,
      // shouldQuery MUST be true for a message that should trigger an assistant
      // turn — the SDK otherwise appends it to the transcript WITHOUT querying
      // and merges it into the next querying message (sdk.d.ts SDKUserMessage).
      shouldQuery,
    };
    // The prompt a recovery re-sends is the last one that queried: a message
    // merged into the running turn (a "later" push: a fork's reminder, the
    // repeat-tool advisory) isn't one, and re-sending it alone would drop the
    // prompt the model never ran.
    if (shouldQuery) this.#lastPushedContent = content;
    try {
      this.#inputQueue.push(msg);
    } catch (err) {
      console.error(`[claude-provider] push failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Every MCP server the query gets. Built-ins go last, so nothing configured
   * or adopted can take their names (some of their tools are pre-approved).
   */
  #mcpServerSet(opts: TurnOpts, oauthMcp: ReturnType<typeof oauthServersForClaude>): Record<string, McpServerConfig> {
    const init = this.#init;
    // Apply a per-call wall-clock timeout to the external (user) servers so a
    // hung MCP tool call surfaces as an SDK error instead of silently wedging
    // the turn. Not applied to the in-process servers. Kept below the session
    // stall watchdog so the SDK signals first.
    const mcpToolTimeoutMs = init.config?.session.mcpToolTimeoutMs ?? 120_000;
    // A server codeoid now signs in to is codeoid's (mounted below), not the CLI's.
    // Under workstream isolation none of the user's own: the CLI runs strict,
    // and every server it may reach is one of codeoid's bridges (G1).
    const userServers = oauthMcp.strict ? {} : withoutServers((init.userMcpServers ?? loadUserMcpServers)(opts.workdir), oauthMcp.deniedUrls);
    // ...but never in place of the user's own server of that name at another
    // address — in this workdir's config, which adopting (from another
    // workdir, perhaps) couldn't see. Theirs stays; codeoid's isn't mounted here.
    const mounts = oauthMcp.mounts();
    // Compared as adopting compares (case, "-" vs "_"): a look-alike of their
    // own server would sit beside it with near-identical tools.
    const loose = (n: string) => n.toLowerCase().replace(/-/g, "_");
    const own = new Set(Object.keys(userServers).map(loose));
    for (const name of Object.keys(mounts)) {
      if (own.has(loose(name))) {
        console.error(`[claude-provider ${init.sessionId.slice(0, 8)}] not mounting codeoid's ${name}: this workdir's own Claude config has a server of that name at another address`);
        delete mounts[name];
      }
    }
    return {
      ...withMcpToolTimeout(userServers, mcpToolTimeoutMs),
      // Registry servers — mounted natively on the SDK (claude owns its client);
      // tool calls surface as `mcp__<server>__<tool>` and gate via canUseTool.
      // Strict (isolated): only the stdio servers needing no secret are the
      // CLI's to run (forNativeMount keeps to those); every HTTP one is a bridge.
      ...withMcpToolTimeout(
        oauthMcp.strict ? stdioOnly(registryServersForClaude(init.mcpRegistry)) : registryServersForClaude(init.mcpRegistry),
        mcpToolTimeoutMs,
      ),
      // Registry OAuth servers the tenant has signed in to — in-process, in
      // front of the daemon-owned client, which holds the token (#390). The
      // hub applies its own per-call timeout.
      ...mounts,
      ...(init.memory
        ? {
            codeoid_memory: buildMemoryMcpServer(init.memory, {
              workspaceId: init.workspaceId,
              sessionId: init.sessionId,
            }),
          }
        : {}),
      // Conductor sessions only — the read-only fleet view (P3). In-process,
      // so the external-server timeout doesn't apply.
      ...(init.fleet ? { codeoid_fleet: init.fleet } : {}),
      ...(init.loop ? { [LOOP_MCP_SERVER_NAME]: init.loop } : {}),
      // The sandbox's ask for a directory to write (sandbox/request-directory.ts): in-process, no token.
      ...(init.requestDirectory ? { [SANDBOX_MCP_SERVER_NAME]: buildSandboxMcpServer(init.sessionId, (_id, input) => (init.requestDirectory as (i: RequestDirectoryInput) => Promise<string>)(input), init.pullRequests?.()) } : {}),
      // Collaboration children only — the role-scoped goal blackboard. Mounted
      // over HTTP rather than in-process precisely so the SAME surface works on
      // gemini/codex; claude deliberately gets no privileged path here (#245).
      // Resolved per query build, not captured at construction — the
      // orchestrator's mount is attached after its Session exists.
      ...blackboardServerEntry(init.blackboardMcp?.()),
    };
  }

  #ensureQueryLoop(opts: TurnOpts): void {
    const desiredAppend = opts.systemPromptAppend ?? "";
    const skillAllowRules = this.#resolveSkillGrants(opts);
    const desiredGrants = skillAllowRules.join("\n");
    const desiredPlugins = (opts.pluginDirs ?? []).join("\n");
    const oauthMcp = oauthServersForClaude(this.#init.mcpRegistry, this.#init.mcpHub, {
      workspaceId: this.#init.workspaceId,
      sessionId: this.#init.sessionId,
      tenant: this.#init.tenant,
    });
    const account = this.#init.resolveAccount?.() ?? null;
    const desiredAccount = account ? `${account.name}:${account.fingerprint}` : "";
    // The session's OS sandbox (#448), read per build: a change reaches the next query.
    const sandbox = this.#init.sandbox?.() ?? null;
    const desiredSandbox = sandboxFingerprint(sandbox);
    this.#skillReadable = sandbox ? skillReadableDirs(opts.pluginDirs) : [];
    // Autonomous mode holds the CLI's searches to the sandbox's bounds (#448 round 9): what is hidden
    // inside them is left out of its Grep and Glob by Read deny rules, fixed at the query's start.
    const exclusions = sandbox?.plan.kind === "native" && opts.mode === "autonomous" ? claudeSearchExclusions(sandbox.spec, sandbox.claudeTemp().commands) : { paths: [], rules: [] };
    const desiredSearchDeny = exclusions.rules.join("\n");

    // Exact tool names we hand the SDK as pre-approved. Kept as its own list
    // (rather than inlined into `allowedTools`) because the PreToolUse hook has
    // to know precisely which tools will SKIP canUseTool, so it can emit the
    // tool_start that canUseTool would otherwise have emitted.
    const autoApprovedToolNames = [
      ...(this.#init.memory ? MEMORY_TOOL_NAMES.map((t) => `mcp__codeoid_memory__${t}`) : []),
      // Widened for the conductor's fleet server — without these entries the
      // mounted server's tools stay unreachable (design §3 gotcha). Note this
      // is FLEET_TOOL_NAMES (the READ set) only: the send-class verbs are
      // deliberately absent so they still ride the owner's approval flow.
      ...(this.#init.fleet ? FLEET_TOOL_NAMES.map((t) => `mcp__codeoid_fleet__${t}`) : []),
      ...(this.#init.loop ? [LOOP_REPORT_TOOL_FQ] : []),
      // An ask itself: the session decides it (owner's confirm, or the project roots in autonomous mode).
      ...(this.#init.requestDirectory ? [REQUEST_DIRECTORY_TOOL_FQ] : []),
    ];
    this.#autoApprovedTools = new Set(autoApprovedToolNames);
    if (this.#consumerTask && this.#inputQueue && !this.#inputQueue.closed) {
      if (
        this.#builtSystemPromptAppend === desiredAppend &&
        this.#builtSkillAllowRules === desiredGrants &&
        this.#builtPluginDirs === desiredPlugins &&
        this.#builtOAuthMcp === oauthMcp.fingerprint &&
        this.#builtAccount === desiredAccount &&
        this.#builtEffort === (opts.effort ?? "") &&
        this.#builtSandbox === desiredSandbox &&
        this.#builtSearchDeny === desiredSearchDeny
      ) {
        return;
      }
      // Per-turn contributions the SDK fixes at query construction changed, so
      // the warm loop would silently use the stale value — rebuild instead.
      // Five triggers: the system-prompt append (before_turn hooks, memory
      // workspace-index refresh — #153), the skill-command grants (a just-
      // approved command must reach allowedTools on the retry — #233), the
      // session-scoped skill plugins (a pack activation applied or swapped),
      // the OAuth MCP servers (adopted, signed in or out — #390), and the
      // Claude account (switched mid-conversation — #392). The
      // fresh query RESUMES the same backing session, so no context is lost.
      // console.log, not error: an expected control-flow event.
      const reason =
        this.#builtSystemPromptAppend !== desiredAppend
          ? `systemPromptAppend changed (${this.#builtSystemPromptAppend.length}B → ${desiredAppend.length}B)`
          : this.#builtSkillAllowRules !== desiredGrants
            ? "skill-command grants changed"
            : this.#builtPluginDirs !== desiredPlugins
              ? "session-scoped skill plugins changed"
              : this.#builtOAuthMcp !== oauthMcp.fingerprint
                ? "OAuth MCP servers changed"
                : this.#builtAccount !== desiredAccount
                  ? `Claude account changed (now ${account?.name ?? "default"})`
                  : this.#builtSandbox !== desiredSandbox
                    ? "OS sandbox changed"
                    : this.#builtSearchDeny !== desiredSearchDeny
                      ? "the sandbox's search exclusions changed (an autonomous mode switch)"
                      : `thinking effort changed (now ${opts.effort ?? "default"})`;
      console.log(
        `[claude-provider ${this.#init.sessionId.slice(0, 8)}] ${reason} — rebuilding query loop`,
      );
      this.#inputQueue?.close();
      this.#abortController?.abort();
      // The generation bump below orphans the old consumer; its identity-
      // guarded finally cannot clobber the new loop's slots.
      //
      // Aborting kills the old CLI, and its background tasks with it — but it
      // will never send the empty level that says so. Send it here, or the
      // session keeps treating dead background agents as live work.
      this.onSessionEvent?.({ type: "background_tasks", tasks: [] });
    }

    const init = this.#init;
    const sessionId = init.sessionId;
    this.#abortController = new AbortController();
    this.#inputQueue = new AsyncQueue<SDKUserMessage>();
    this.#builtSystemPromptAppend = desiredAppend;
    this.#builtSkillAllowRules = desiredGrants;
    this.#builtPluginDirs = desiredPlugins;
    this.#builtOAuthMcp = oauthMcp.fingerprint;
    this.#builtAccount = desiredAccount;
    this.#builtEffort = opts.effort ?? "";
    this.#builtSandbox = desiredSandbox;
    this.#builtSearchDeny = desiredSearchDeny;
    this.#loopGeneration += 1;
    const myGeneration = this.#loopGeneration;

    const sessionOpts = this.#hasQueried
      ? { resume: this.#claudeCodeSessionId }
      : { sessionId: this.#claudeCodeSessionId };
    // What this query's CLI was started with — its argv names it (backendProcessIds).
    this.#spawnedWithId = this.#claudeCodeSessionId;

    const merged = this.#mcpServerSet(opts, oauthMcp);
    const mcpServers = Object.keys(merged).length > 0 ? merged : undefined;

    // skillAllowRules computed above (used in the rebuild guard).
    this.#translateState.cwd = opts.workdir;
    // A rebuilt loop starts a new stream; an anchor from the old one (a turn
    // that ended without a result) must not be paired with the next result.
    this.#translateState.lastChainUuid = null;
    const queryEnv = withForkBoundary(
      withShellBasics(withExtraEnv(
        account
          ? account.apply(buildAgentEnv(process.env))
          : buildAgentEnv(process.env, {
              gatewayCredential: init.identityManager?.getGatewayCredential(init.sessionId),
            }),
        init.extraEnv,
      )),
      init.forkBoundary?.(),
    );
    // The OS sandbox (#448): Claude Code's own with codeoid's policy (and its
    // temp dirs in the env), or the whole CLI inside the session's sandbox.
    // The last query's sandbox goes with it.
    void this.#sandboxHandle?.close();
    this.#sandboxHandle = null;
    const { env: sandboxEnv, ...sandboxOptions } = claudeSandboxOptions(sandbox, queryEnv, opts.workdir, (h) => {
      this.#sandboxHandle = h;
    });
    // The CLI's own context files, where this query's CLI keeps them (its config dir, its temp dir).
    const cliEnv = sandboxEnv ?? queryEnv;
    this.#hostFiles = sandbox?.plan.fileTools === false
      ? {
          ...claudeHostFiles({ configDir: cliEnv.CLAUDE_CONFIG_DIR || join(cliEnv.HOME || homedir(), ".claude"), cliTempDir: cliEnv.CLAUDE_CODE_TMPDIR ?? null, workdir: opts.workdir }),
          searchExcluded: exclusions.paths,
        }
      : {};
    // The bundled CLI unless providers.claude.command names one it may use instead (executable.ts).
    const executable = resolveClaudeExecutable(this.#init.config?.providers?.claude?.command);
    if (executable.note && executable.note !== this.#executableNote) {
      this.#executableNote = executable.note;
      console.warn(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] ${executable.note}`);
      // Shown in the turn this query serves: the loop is built before a new turn's queue opens.
      this.#pendingExecutableNote = executable.note;
      if (this.#currentTurnQueue) this.#flushExecutableNote();
    }
    this.#query = query({
      prompt: this.#inputQueue,
      options: {
        ...(executable.path ? { pathToClaudeCodeExecutable: executable.path } : {}),
        cwd: opts.workdir,
        abortController: this.#abortController,
        // Explicit env allowlist — never inherit the daemon's full process.env
        // (which holds the root ZeroID key + control-channel secrets). See
        // buildAgentEnv (GHSA-38vh vector 3).
        //
        // The gateway credential is resolved HERE rather than at construction:
        // the session identity is registered on the first send
        // (`#ensureAgentIdentity`, gated on `!provider.hasQueried`), so it does
        // not exist when this provider is built — and reading it too early
        // would silently leave every call on the badge, which is the bug
        // (forge#111) rather than a partial fix for it.
        //
        // A chosen Claude account REPLACES the credential entirely (every
        // competing credential variable removed, its own set — see
        // applyAccountEnv). The forge gateway re-point applies only to the
        // daemon's own environment: a named account carries the user's own
        // gateway token, which must never be swapped for an agent identity.
        //
        // The caller's extra env (a loop worker's) goes on last; withExtraEnv
        // refuses every ANTHROPIC_/CLAUDE_ and credential-shaped key, so it
        // can never undo the account or the gateway re-point.
        //
        // A fork's boundary goes on after all of it (withForkBoundary).
        env: sandboxEnv ?? queryEnv,
        allowedTools: [
          // Every EXACT TOOL NAME here is auto-approved by the SDK BEFORE
          // canUseTool is consulted, so it never reaches our gate — the SDK
          // says so itself via CLAUDE_SDK_CAN_USE_TOOL_SHADOWED. Since
          // canUseTool is this provider's only tool_start emitter, each of
          // these would otherwise run completely invisibly. They are recorded
          // in #autoApprovedTools so the PreToolUse hook can emit their
          // tool_start instead.
          //
          // Bash allow-RULES (`Bash(cmd:*)`) are patterns, not tool names, and
          // are deliberately NOT recorded: Bash itself still goes through
          // canUseTool, which already emits for it.
          ...autoApprovedToolNames,
          // Verbatim grants for the shell substitutions our installed skills
          // declare — without these a headless session silently expands the
          // whole slash command to nothing. See skillCommandAllowRules.
          ...skillAllowRules,
        ],
        permissionMode: "default",
        includePartialMessages: true,
        persistSession: true,
        // `display` defaults to "omitted" on Opus 5 / 4.8 / 4.7, Sonnet 5, and
        // Fable 5 — which streams thinking blocks whose text is EMPTY. Codeoid
        // then committed them as a placeholder, so every reasoning block in the
        // UI expanded onto nothing (measured: 3,445 of 3,450 on one session).
        // "summarized" returns readable reasoning instead. It is free: display
        // controls visibility only, and thinking is billed identically either
        // way — the tokens were already spent, we just weren't being shown
        // anything for them. (The raw chain of thought is never exposed on any
        // model; this is a summary of it.)
        // Thinking effort (#417): Off disables thinking; any other level rides
        // on adaptive thinking.
        ...claudeEffortOptions(opts.effort),
        // An account may name models its own way (a Bedrock account's mappings).
        ...modelOptions(opts.model, opts.fallbackModel, account),
        ...(opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
        // The OS sandbox (#448): Claude Code's own with codeoid's policy, or
        // the whole CLI started inside the session's (Docker).
        ...sandboxOptions,
        stderr: (data: string) => {
          process.stderr.write(`[claude-subprocess ${sessionId.slice(0, 8)}] ${data}`);
        },
        ...(mcpServers ? { mcpServers } : {}),
        // Any non-empty append (memory guidance, conductor contract) rides on
        // the claude_code preset — previously gated on memory alone, which
        // silently dropped non-memory appends.
        ...(init.memory || desiredAppend
          ? {
              systemPrompt: {
                type: "preset" as const,
                preset: "claude_code" as const,
                append: desiredAppend,
              },
            }
          : {}),
        // Ambient-pack subagents → the SDK's programmatic `agents` option.
        // (Pack subagents live in the registry cache, not a `.claude/agents`
        // tier, so they're injected rather than discovered.)
        ...packAgentsOption(opts.subagents),
        // Session-scoped pack skills (`pipeline.skillScope: "session"`) → the
        // SDK's `plugins` option: discovered for THIS session only, never
        // linked into `~/.claude/skills`.
        ...packPluginsOption(opts.pluginDirs),
        ...sessionOpts,
        // Load BOTH the project tier (`<workdir>/.claude`) and the user tier
        // (`~/.claude`). Under the default global skill scope a pack installs
        // its runnable skills into `~/.claude/skills/` (pack-service
        // #linkSkills), so a project-only source silently dropped them and
        // `/spec`-style skill invocations came back "Unknown command".
        // `skills: "all"` then enables every discovered skill (user tier,
        // project tier, and session plugins alike) for auto-selection + slash
        // invocation. In the sandbox `~/.claude` is codeoid-controlled; in local
        // mode this also surfaces the user's own skills, which is the intended
        // behaviour.
        settingSources: ["project", "user"],
        // Workstream isolation (G1): only the servers codeoid passes — no
        // `~/.claude.json`, no `.mcp.json`, no plugin's, no agent's own.
        ...(oauthMcp.strict ? { strictMcpConfig: true } : {}),
        // The CLI must not connect its own copy of a server codeoid signs in
        // to (from ~/.claude.json, a .mcp.json): the flag-settings denylist,
        // by URL, keeps it from dialing it at all (#390).
        // And in autonomous mode a sandboxed CLI's Grep and Glob leave out what the sandbox hides
        // inside what its commands see (#448 round 9, claudeSearchExclusions).
        ...(oauthMcp.deniedUrls.length > 0 || exclusions.rules.length > 0
          ? {
              settings: {
                ...(oauthMcp.deniedUrls.length > 0 ? { deniedMcpServers: oauthMcp.deniedUrls.map((serverUrl) => ({ serverUrl })) } : {}),
                ...(exclusions.rules.length > 0 ? { permissions: { deny: exclusions.rules } } : {}),
              },
            }
          : {}),
        skills: "all",
        // Permission to RUN a skill's command is not permission to READ the
        // files it touches — the two gates are independent and fail in that
        // order. See skillSandboxDirs. Session plugins' `skills/` are symlinks
        // into the registry cache, so they need the same real-parent grant.
        additionalDirectories: skillSandboxDirs([
          join(homedir(), ".claude", "skills"),
          join(opts.workdir, ".claude", "skills"),
          ...pluginSkillDirs(opts.pluginDirs),
        ]),
        // (The same grant, less the workspace's own tier, is what the gate lets its file tools read outside a sandbox: hostReadable.)

        hooks: {
          PreToolUse: [{
            hooks: [async (rawInput) => {
              const input = rawInput as PreToolUseHookInput;
              // A fork's parent's work, still reaching this backend: decided
              // before anything else, and fail-closed (#refuseForeignCall).
              // HERE, not only in Session's gate: the CLI runs some calls
              // without asking canUseTool (reads inside the workdir,
              // `permissions.allow` rules, the pre-approved tools below), and
              // this hook sees every call.
              const foreign = this.#refuseForeignCall(input);
              if (foreign) return foreign;
              // The CLI's own worktrees aren't sandboxed (#448 round 6): its
              // EnterWorktree (which it runs without asking canUseTool) and
              // ExitWorktree are refused while the session is.
              const worktree = cliWorktreeDecision(input.tool_name, sandbox !== null);
              if (worktree) return worktree;
              // A command the model asks to run outside the OS sandbox (#448)
              // never runs on an allow rule: canUseTool, where codeoid asks
              // the owner (refuses it in autonomous mode).
              if (sandbox?.plan.kind === "native" && asksUnsandboxed(input.tool_input)) {
                return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask" as const, permissionDecisionReason: "asks to run outside the sandbox" } };
              }
              // Where the CLI says this call runs (its shell's persisted cwd,
              // which a Grep or Glob's relative path is resolved from too), for
              // the gate's own judgement in canUseTool (#shellCwds).
              this.#rememberShellCwd(input);
              // The secret-path rule (secret-paths.ts) is enforced HERE too,
              // not only in Session's canUseTool gate: the CLI allows some calls
              // itself without asking canUseTool (reads inside the workdir in
              // default mode, `permissions.allow` rules, pre-approved tools), and
              // this hook sees every call whatever its permission outcome. `ask`
              // hands the call to canUseTool, where the owner decides.
              // Fail-closed too (#secretPathDecision).
              const secret = this.#secretPathDecision(input, opts.workdir);
              if (secret) return secret;
              // The workstream fence (workstreams §7.3): a call in another
              // workstream's folders is refused here, before any allow rule.
              // Fail-closed: a throw refuses.
              if (init.workstreamFenceRefusal) {
                let fenced: string | null;
                try {
                  fenced = init.workstreamFenceRefusal(input.tool_name, input.tool_input, hookShellCwd(input));
                } catch (err) {
                  console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] checking a call against the workstream fence failed, refusing it: ${err instanceof Error ? err.message : String(err)}`);
                  fenced = "codeoid couldn't check this call against the session's workstream, so it was refused.";
                }
                if (fenced) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: fenced } };
              }
              // The owner's saved deny rules (secrets-and-memory-design.md §4.1): refused here,
              // before any allow rule of the CLI's own settings (a repository's included). Fail-closed.
              if (init.approvalRuleRefusal) {
                let ruled: string | null;
                try {
                  ruled = init.approvalRuleRefusal(input.tool_name, input.tool_input, hookShellCwd(input));
                } catch (err) {
                  console.error(`[claude-provider ${this.#init.sessionId.slice(0, 8)}] checking a call against the saved rules failed, refusing it: ${err instanceof Error ? err.message : String(err)}`);
                  ruled = "codeoid couldn't check this call against your saved rules, so it was refused.";
                }
                if (ruled) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: ruled } };
              }
              // A shell command is judged by what it runs (#431): a risky one,
              // one the gate can't read, or one naming a credential file never
              // runs on an allow rule — it goes to canUseTool, which decides.
              // Fail-closed (#shellRiskDecision).
              const shellRisk = this.#shellRiskDecision(input, opts.workdir);
              if (shellRisk) return shellRisk;
              // While sandboxed (#448) a file tool writing the repository's git structure or the
              // project settings (read-only to commands; this tool runs outside the sandbox) goes
              // to codeoid's gate (asked, or refused in autonomous mode): never on an allow rule. Fail-closed.
              if (sandbox?.plan.fileTools === false) {
                const held = heldWriteDecision(input, opts.workdir, sandbox.spec.addedDirs ?? []);
                if (held) return held;
                // And in autonomous mode any file tool beyond what the sandbox allows its commands
                // (#448 rounds 8, 9): to the gate, which refuses it, never on an allow rule. Fail-closed.
                // Guarded and interactive mode leave it to the CLI and the gate, as without a sandbox.
                this.#noteToolResultsDir(input);
                if (init.isAutonomous?.() ?? true) {
                  const outside = hostFileDecision(input, opts.workdir, sandbox, this.hostReadable(), this.#hostFiles);
                  if (outside) return outside;
                }
              }
              // Past this point a throw fails OPEN: the CLI takes a hook that
              // errors as having no opinion (its createHookCallback returns {}),
              // so a call it would allow itself goes ahead.
              // Stand in for canUseTool on the tools the SDK pre-approved.
              // Those never reach the gate, and the gate is the only place this
              // provider emits tool_start — so without this every memory recall
              // and every conductor fleet read executed with no tool_call
              // message at all: absent from the transcript, absent from the UI,
              // and absent from the verbatim episode record that is the point
              // of capturing them. Confirmed on a live instance: 409 mcp.init
              // listings across 18 transcripts, and zero memory tool calls.
              //
              // Emitted ONLY for names in #autoApprovedTools, which is exactly
              // the set that skips canUseTool, so a tool can never be emitted
              // twice. tool_use_id is the SDK's own id, matching what
              // canUseTool would have used, so tool_complete correlates and
              // Session's own auto-approve (these are isSafeTool reads) keeps
              // them from prompting.
              if (this.#autoApprovedTools.has(input.tool_name)) {
                // agent_id is set only when the hook fires inside a sub-agent.
                // Without it a background agent's recall between turns reads as
                // the MAIN agent and opens a phantom adopted turn.
                const agentId = input.agent_id;
                this.#emit({
                  type: "tool_start",
                  toolId: randomUUID(),
                  sdkToolUseId: input.tool_use_id,
                  ...(agentId ? { sdkAgentId: agentId } : {}),
                  name: input.tool_name,
                  input: (input.tool_input ?? {}) as Record<string, unknown>,
                  approvalId: randomUUID(),
                });
              }
              init.store.audit(
                this.#currentSender?.sub ?? "unknown",
                "session.tool_call",
                sessionId,
                `tool=${input.tool_name}`,
              );
              // Compression rewrite.
              if (init.config && init.compressionRegistry) {
                const rewritten = rewriteBashToolInput({
                  toolName: input.tool_name,
                  toolInput: (input.tool_input ?? {}) as Record<string, unknown>,
                  config: init.config,
                  registry: init.compressionRegistry,
                  workdir: opts.workdir,
                });
                if (rewritten) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse" as const,
                      updatedInput: rewritten,
                    },
                  };
                }
              }
              return {};
            }],
          }],

          SubagentStart: [{
            hooks: [async (rawInput) => {
              const input = rawInput as SubagentStartHookInput;
              const agentId = input.agent_id ?? "unknown";
              const agentType = input.agent_type ?? "unknown";
              this.#emit({ type: "subagent_start", agentId, agentType });
              return {};
            }],
          }],

          SubagentStop: [{
            hooks: [async (rawInput) => {
              const input = rawInput as SubagentStopHookInput;
              this.#emit({ type: "subagent_stop", agentId: input.agent_id ?? "unknown" });
              return {};
            }],
          }],
        },

        canUseTool: async (toolName, input, options) => {
          const toolId = randomUUID();
          const approvalId = randomUUID();
          const inputObj = input as Record<string, unknown>;

          // Correlate by the SDK's own tool_use_id, passed directly to this
          // callback. Never reconstruct it from a PreToolUse-fed name-keyed
          // FIFO: the SDK skips canUseTool for auto-allowed tools
          // (allowedTools / project permissions.allow), so any allow rule
          // desyncs such a queue and mis-correlates every later tool call
          // in the session (issue #81).
          const sdkToolUseId = options?.toolUseID;
          if (!sdkToolUseId) {
            return { behavior: "deny" as const, message: "Unable to correlate tool use id" };
          }
          const sdkAgentId = options?.agentID;
          // A fork's refusal of its parent's work, again (#refuseForeignCall):
          // the PreToolUse hook decides first, so this only catches a call it
          // didn't. Before tool_start, so nothing of it is shown.
          const foreign = this.#refuseForeignCall({ tool_name: toolName, tool_input: input, ...(sdkAgentId ? { agent_id: sdkAgentId } : {}) });
          if (foreign) return { behavior: "deny" as const, message: foreign.hookSpecificOutput.permissionDecisionReason };
          // The CLI's own worktree tools, again (cliWorktreeDecision).
          const worktree = cliWorktreeDecision(toolName, sandbox !== null);
          if (worktree) return { behavior: "deny" as const, message: worktree.hookSpecificOutput.permissionDecisionReason };

          // A shell call is judged from where the CLI's Bash is now, as its
          // PreToolUse hook reported; not known (null) when it didn't.
          const shellCwd = this.#shellCwds.get(sdkToolUseId) ?? null;
          this.#shellCwds.delete(sdkToolUseId);

          // Emit tool_start — Session creates the SessionMessage.
          this.#emit({
            type: "tool_start",
            toolId,
            sdkToolUseId,
            sdkAgentId,
            name: toolName,
            input: inputObj,
            approvalId,
            ...(shellCwd !== undefined ? { shellCwd } : {}),
          });

          // Call Session's approval gate (may block until user responds).
          const canUse = this.#currentCanUseTool;
          if (!canUse) return { behavior: "deny" as const, message: "provider not ready" };
          const result = await canUse(toolId, approvalId, toolName, inputObj, options?.signal, sdkAgentId, shellCwd);
          if (result.behavior === "allow") {
            return { behavior: "allow", updatedInput: result.updatedInput as Record<string, unknown> | undefined };
          }
          return { behavior: "deny", message: result.message ?? "Denied" };
        },
      },
    });

    this.#hasQueried = true;

    // Fetch the live model catalog best-effort. Not from a Bedrock account:
    // its catalog lists that endpoint's ids, and the cache is every Claude
    // session's, whatever its account.
    if (init.onModels && account?.kind !== "bedrock") {
      void this.#query
        .supportedModels()
        .then((m) => init.onModels?.(m.map(claudeCatalogEntry)))
        .catch(() => {});
    }

    const query$ = this.#query;
    const ac = this.#abortController;
    const queue$ = this.#inputQueue;
    let recoverContent: string | null = null;
    let selfTask: Promise<void> | null = null;

    selfTask = this.#consumerTask = (async () => {
      try {
        for await (const msg of query$) {
          // Superseded by a rebuild: drop late translations instead of
          // emitting them into the NEW loop's turn queue.
          if (this.#loopGeneration !== myGeneration) break;
          this.#translateSDKMessage(msg);
        }
      } catch (err) {
        if (!ac.signal.aborted && this.#loopGeneration === myGeneration) {
          const emsg = err instanceof Error ? err.message : String(err);
          if (
            this.#hasQueried &&
            !this.#backingRecoveryAttempted &&
            this.#lastPushedContent !== null &&
            /No conversation found with session ID/i.test(emsg)
          ) {
            console.error(`[claude-provider ${sessionId.slice(0, 8)}] backing session missing — scheduling recovery`);
            recoverContent = this.#lastPushedContent;
          } else {
            console.error(`[claude-provider ${sessionId.slice(0, 8)}] SDK query failed: ${emsg}`);
            this.#emit({ type: "error", message: emsg });
          }
        }
      } finally {
        // Close the current turn queue — session's for-await loop will
        // finish. Generation-guarded: after a rebuild this queue belongs to
        // the NEW loop and closing it would instantly end the new turn.
        if (this.#loopGeneration === myGeneration) {
          this.#currentTurnQueue?.close();
          this.#currentTurnQueue = null;
          // However the loop ended — clean exit, the CLI crashing, a hard
          // abort, backing-session recovery — the CLI is gone and its
          // background tasks with it, and a dead CLI never sends the empty
          // level. Say so, or the session keeps treating dead background
          // agents as live and skips their cleanup at every boundary.
          this.onSessionEvent?.({ type: "background_tasks", tasks: [] });
        }

        if (this.#query === query$) this.#query = null;
        if (this.#abortController === ac) this.#abortController = null;
        queue$?.close();
        if (this.#inputQueue === queue$) this.#inputQueue = null;
        if (this.#consumerTask === selfTask) this.#consumerTask = null;
      }

      // Post-teardown recovery. Skipped for superseded loops — the rebuild
      // already owns the session's continuity.
      if (recoverContent !== null && this.#loopGeneration === myGeneration) {
        this.#backingRecoveryAttempted = true;
        this.onRecoveryNeeded?.(recoverContent);
      }
    })();
  }

  /**
   * TS-private test seam: emit as the SDK translation would, so the delivery
   * policy (turn queue → session channel → carryover) is testable without a
   * live SDK loop. Do NOT call from production code.
   */
  _emitForTest(event: ProviderEvent): void {
    this.#emit(event);
  }

  /** Push a ProviderEvent to the active per-turn queue. */
  #emit(event: ProviderEvent): void {
    // A backing that just completed a turn is resumable: recovery may arm again.
    if (event.type === "turn_done" && !event.result.isError) this.#backingRecoveryAttempted = false;
    const queue = this.#currentTurnQueue;
    if (queue) {
      try {
        queue.push(event);
        return;
      } catch (err) {
        this.#handleUndeliverable(event, err instanceof Error ? err.name : "unknown");
        return;
      }
    }
    if (this.#adoptTurn(event)) return;
    this.#handleUndeliverable(event, "no-queue");
  }

  /**
   * The main agent is running with no turn open: the CLI started a turn on its
   * own — it does this to answer a finished background task, delivering the
   * result to the model as harness input. Open a turn queue for it and hand it
   * to the session, which consumes it like a prompted turn. Before this the
   * whole turn was dropped event by event: its reply never rendered, and an
   * approval requested inside it blocked the session on a prompt nobody saw.
   *
   * Only MAIN-agent activity opens a turn — a sub-agent's text/thinking
   * (tagged with its parent tool call), its model calls, and its lifecycle
   * events are background work, not a turn.
   */
  #adoptTurn(event: ProviderEvent): boolean {
    const onSessionEvent = this.onSessionEvent;
    if (!onSessionEvent || !opensAdoptedTurn(event)) return false;
    // No prompt was pushed for this turn: the last one belongs to a turn that
    // already ended, so no recovery (a zero-turn re-send, a backing recovery,
    // a skill grant's retry) may send it again here. A prompt pushed into
    // this turn later sets it as usual.
    this.#lastPushedContent = null;
    const turnQueue = new AsyncQueue<ProviderEvent>();
    this.#currentTurnQueue = turnQueue;
    turnQueue.push(event);
    const run: TurnRun = {
      ...this.#makeTurnRun(turnQueue),
      bindGate: (gate) => {
        this.#currentCanUseTool = gate.canUseTool;
        this.#currentRequestUserInput = gate.requestUserInput ?? null;
        this.#currentSender = gate.sender ?? null;
      },
    };
    onSessionEvent({ type: "turn_started", run });
    return true;
  }

  /**
   * A provider event had nowhere to go — the turn queue was closed (the
   * consumer finished and called endTurn), full, or already nulled after the
   * SDK loop ended.
   *
   * This used to be a bare `catch {}`, which is how the whole class of bugs
   * stayed invisible: a lost `subagent_stop` left its sub-agent dangling for the
   * life of the session (and its delegated ZeroID token live), and a lost
   * `tool_complete` stranded the status at `tool_running`, with nothing logged
   * to explain either.
   *
   * Id-keyed lifecycle events are buffered and replayed into the next turn's
   * queue, where their handlers are idempotent no-ops if the boundary sweep
   * already reconciled them. Everything else is logged only — replaying a stale
   * `turn_done` would end the next turn the instant it began, and stale text
   * would corrupt its transcript.
   */
  #handleUndeliverable(event: ProviderEvent, reason: string): void {
    // A background agent's own lifecycle (a tool call, its result, a sub-agent
    // starting or stopping) happens on the agent's schedule, not the turn's —
    // it routinely lands after turn_done. Deliver it to the session NOW rather
    // than dropping it (a dropped tool_start means its approval card never
    // renders and the session blocks on a prompt nobody can see) or deferring
    // it to the next turn (a deferred tool_complete strands the status).
    const onSessionEvent = this.onSessionEvent;
    if (onSessionEvent && isBackgroundLifecycleEvent(event)) {
      onSessionEvent({ type: "background_event", event });
      return;
    }
    const carryable = CARRYOVER_EVENT_TYPES.has(event.type);
    if (carryable && this.#carryover.length < MAX_CARRYOVER_EVENTS) {
      this.#carryover.push(event);
    }
    // One line per (loop generation, event type, reason): enough to diagnose a
    // recurring loss, not enough to flood a long session.
    const key = `${this.#loopGeneration}:${event.type}:${reason}`;
    if (this.#undeliverableLogged.has(key)) return;
    this.#undeliverableLogged.add(key);
    const disposition = carryable
      ? this.#carryover.length < MAX_CARRYOVER_EVENTS
        ? "buffered for the next turn"
        : "DROPPED (carryover full)"
      : "dropped";
    console.error(
      `[claude-provider ${this.#claudeCodeSessionId.slice(0, 8)}] "${event.type}" undeliverable (${reason}) — ${disposition}`,
    );
  }

  /**
   * Decide which skill-declared commands this query may run (#233).
   *
   * Only commands a human has already approved are granted. Anything new (or
   * changed — the key is the verbatim command) is NOT granted; an approval is
   * requested out-of-band and persisted, so it takes effect from the next turn.
   *
   * When a command is blocked, the turn PARKS (waiting_approval) rather than
   * failing: {@link #tryHandleSkillBlock} raises an approval and, once granted,
   * the loop rebuilds (grants are in the reuse guard) and the same prompt is
   * retried in place. Pure + side-effect-free so it is safe to call on every
   * warm-loop check.
   */
  #resolveSkillGrants(opts: TurnOpts): string[] {
    const declared = skillCommandAllowRules([
      join(homedir(), ".claude", "skills"),
      join(opts.workdir, ".claude", "skills"),
      // Session-scoped pack skills declare `!`…`` substitutions too; without
      // scanning them a plugin skill would expand to nothing exactly like a
      // linked one did before #233.
      ...pluginSkillDirs(opts.pluginDirs),
    ]);
    if (declared.length === 0) return [];
    const decided = this.#init.store.getSkillCommandGrants(this.#init.workspaceId);
    return declared.filter((rule) => decided.get(rule) === true);
  }

  /**
   * A zero-turn run was caused by a blocked skill command. Try to PARK the turn
   * for approval instead of failing it. Returns true if handled (caller then
   * suppresses the terminal error), false to fall through to the normal error.
   *
   * Demand-driven: we ask only for the command that actually blocked (parsed
   * from the stderr), never the whole declared set — one prompt tied to what
   * the user just ran, not 31 across their skills tree.
   *
   * Falls through (false → terminal error) when there is no dialog channel, or
   * when the blocked command is ALREADY granted — a granted command that still
   * blocks means the grant is not taking effect, and retrying would loop.
   */
  #tryHandleSkillBlock(stderr: string): boolean {
    const m = /pattern "!`([^`\n]+)`"/.exec(stderr);
    if (!m) return false;
    const command = m[1].trim();
    const rule = `Bash(${command})`;
    // Before the channel check: explained even when nothing could be asked.
    if (isUngrantableSkillCommand(command)) {
      // Not grantable (see skillCommandAllowRules): fail the turn now rather
      // than ask for an approval that could never take effect.
      this.#failSkillTurn(
        command,
        "it cannot be safely written as one exact permission rule (a * wildcard, unbalanced parentheses, text after an inner ')', or a stray backslash) — allowing it could let the agent run more than this command unasked; change the skill to name a plain command",
      );
      return true;
    }
    if (!this.#currentRequestUserInput) return false;
    const decided = this.#init.store.getSkillCommandGrants(this.#init.workspaceId);
    if (decided.get(rule) === true) return false; // granted yet blocked → don't loop

    // Park the turn (waiting_approval) — this does NOT end it. A duplicate
    // result for an already-pending command re-parks without re-asking.
    this.#emit({ type: "approval_pending", command });
    if (!this.#pendingSkillApprovals.has(rule)) {
      this.#pendingSkillApprovals.add(rule);
      void this.#approveAndRetry(command, rule);
    }
    return true;
  }

  /**
   * Await the human's decision on a parked skill command, then resolve the turn:
   * approve → persist + retry the same prompt in place; deny/cancel → fail the
   * turn cleanly with a reason.
   *
   * Raised through `requestUserInput`, NOT `canUseTool`, and deliberately not
   * keyed on session mode. Mode says how much you trust the AGENT's judgment;
   * this asks whether you trust code an installed PACK runs unconditionally,
   * fixed at install time and invisible in the tool stream. Those are
   * orthogonal — routing it through canUseTool meant `autonomous` auto-approved
   * it with no dialog, the exact silent-shell class this work closes.
   */
  async #approveAndRetry(command: string, rule: string): Promise<void> {
    const ask = this.#currentRequestUserInput;
    try {
      if (!ask) {
        this.#failSkillTurn(command, "no approval channel is attached");
        return;
      }
      const answer = await ask({
        method: "confirm",
        // The WHOLE command is in the title, so every surface that shows only
        // the title — `codeoid ls`, the TUI prompt line — shows exactly what is
        // approved (a truncated one could hide its tail behind a one-key yes).
        title: `Allow the skill command \`${command}\`?`,
        message: `A skill needs to run:\n\n    ${command}\n\nIt runs when the slash command expands, before the agent starts, so it never appears in the tool stream. Approve and I'll continue automatically; the choice is remembered for this workspace.`,
      });
      // `cancelled` = dismissal / timeout / interrupt / teardown / nobody able
      // to answer — "no answer", never consent. Persist nothing (so a real
      // decision can still be made later) but fail THIS turn, since a parked
      // turn would otherwise hang.
      if (answer.cancelled) {
        this.#failSkillTurn(command, skillNoAnswer(answer.reason ?? "dismissed", command, this.#lastTurnOpts?.workdir));
        return;
      }
      const allowed = answer.confirmed === true;
      this.#init.store.setSkillCommandGrant(this.#init.workspaceId, rule, allowed);
      // The answering client is audited by the session (session.ui_response);
      // this records what that answer granted, like skill.grant does.
      this.#init.store.audit(
        "skill-approval",
        allowed ? "skill.grant" : "skill.deny",
        this.#init.sessionId,
        `command=${redactCommand(command)}`,
      );
      console.error(
        `[claude-provider ${this.#init.sessionId.slice(0, 8)}] skill command ${allowed ? "approved" : "denied"}: ${redactCommand(command).slice(0, 60)}`,
      );
      if (allowed) this.#retryAfterGrant();
      else this.#failSkillTurn(command, "you denied it");
    } catch (err) {
      this.#failSkillTurn(
        command,
        `approval failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.#pendingSkillApprovals.delete(rule);
    }
  }

  /**
   * Retry the parked prompt in place: rebuild the query loop (the changed grant
   * is in the reuse guard, so this re-reads it into allowedTools) and re-push
   * the same content into the SAME turn queue. From the session's view the one
   * turn simply resumes — no new run, no second consumer.
   */
  #retryAfterGrant(): void {
    if (!this.#lastTurnOpts || this.#lastPushedContent === null) {
      this.#failSkillTurn("", "internal: no prompt to retry");
      return;
    }
    this.#emit({ type: "custom_message", role: "info", content: "Approved — continuing…" });
    this.#ensureQueryLoop(this.#lastTurnOpts);
    this.#pushSDKMessage(this.#lastPushedContent, "later", true);
  }

  /**
   * Re-send a prompt the backend consumed without running it.
   *
   * A zero-turn result with NO `<local-command-stderr>` is the unexplained
   * variant: the SDK reports `subtype: "success"`, the model never ran, and
   * nothing says why. Observed after a long session idle, where the result
   * lands ~2s after the prompt and immediately behind a fresh `system:init` —
   * i.e. the loop had gone cold and the first prompt into the rebuilt one was
   * swallowed. Before this, the prompt was simply lost and the user retyped it.
   *
   * Re-sending is safe *because* it is a zero-turn: `num_turns === 0` means no
   * assistant turn ran, so no tool executed and there is no side effect to
   * duplicate. That is what separates this from a normal failed turn, which we
   * must never silently repeat.
   *
   * Deliberately keyed on `num_turns` — a typed field carrying correct data —
   * rather than on any cause, so it recovers whatever produced the zero turn
   * and does not depend on the upstream reporting defect being fixed
   * (anthropics/claude-code#80223, still open).
   *
   * Scoped tightly: only when NO stderr explains it (a real skill-command
   * denial is #233's parked-approval path, and re-sending it would just be
   * denied again), and only once per turn.
   *
   * Returns true when the turn was re-sent — the caller then suppresses the
   * translation, so no terminal `turn_done` is emitted and the Session keeps
   * the turn open, exactly as the #233 park does.
   */
  #tryRecoverConsumedPrompt(): boolean {
    const tag = `[claude-provider ${this.#init.sessionId.slice(0, 8)}]`;
    // Falling through emits the real turn_done error, so the USER sees the
    // failure either way. These lines are for the operator: they separate "the
    // retry ran and also came back empty" from "never retried", which is the
    // difference between a backend that is wedged and a one-off swallow.
    if (this.#zeroTurnRecoveryAttempted) {
      console.error(
        `${tag} zero-turn again after the re-send — giving up, surfacing as a turn error`,
      );
      return false;
    }
    if (!this.#lastTurnOpts || this.#lastPushedContent === null) {
      console.error(`${tag} zero-turn with no reported cause and no prompt to re-send`);
      return false;
    }
    this.#zeroTurnRecoveryAttempted = true;
    console.error(
      `${tag} zero-turn with no reported cause — re-sending the consumed prompt (${this.#lastPushedContent.length}B)`,
    );
    this.#emit({
      type: "custom_message",
      role: "info",
      content: "The backend consumed the prompt without running it — re-sending…",
    });
    this.#ensureQueryLoop(this.#lastTurnOpts);
    this.#pushSDKMessage(this.#lastPushedContent, "later", true);
    return true;
  }

  /** End a parked skill turn as a clean error (denied / dismissed / broken). */
  #failSkillTurn(command: string, reason: string): void {
    const detail = command ? `: ${command}` : "";
    this.#emit({
      type: "turn_done",
      result: {
        providerId: this.id,
        model: "unknown",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalCostUsd: 0,
        costSource: "free", // no model call was made
        durationMs: 0,
        isError: true,
        errorMessage: `Skill command not run — ${reason}${detail}`,
      },
    });
  }

  /** Translate one SDKMessage to ProviderEvents. */
  #translateSDKMessage(msg: SDKMessage): void {
    const m = msg as { type?: string; num_turns?: number };
    // A zero-turn caused by a blocked skill command is RECOVERABLE: park the
    // turn for approval instead of letting the pure translator turn it into a
    // terminal error. We intercept BEFORE translating and, when handled,
    // suppress the pure translation entirely (its only output for this result
    // would have been the turn_done error we are replacing). Clear the carried
    // stderr ourselves since the translator normally does that on a result.
    const stderr = this.#translateState.lastLocalCommandStderr;
    if (
      m.type === "result" &&
      m.num_turns === 0 &&
      stderr &&
      this.#tryHandleSkillBlock(stderr)
    ) {
      this.#translateState.lastLocalCommandStderr = null;
      return;
    }
    // The UNEXPLAINED zero-turn: same "prompt consumed, model never ran", but
    // with no stderr naming a cause. Re-send it once rather than losing it.
    // Same suppression contract as the skill-block branch above.
    if (m.type === "result" && m.num_turns === 0 && !stderr && this.#tryRecoverConsumedPrompt()) {
      return;
    }
    translateSDKMessage(msg, this.#emit.bind(this), this.id, this.#translateState, (e) => this.onSessionEvent?.(e));
  }
}

// ── Pure translation (exported for unit tests) ────────────────────────────────

/**
 * Cross-message carry-over for {@link translateSDKMessage}. The SDK reports a
 * failed slash-command expansion on one message and the resulting zero-turn
 * `result` on a later one, so the cause has to survive between calls. Owned by
 * the caller (one per session) to keep the translator itself free of module
 * state — two concurrent sessions never share a bag.
 */
export interface TranslateState {
  /** Last `<local-command-stderr>` seen since the previous result. */
  lastLocalCommandStderr: string | null;
  /**
   * The PRIMARY model id for the turn, as the SDK named it on its `init`
   * message (e.g. `claude-opus-5-5`).
   *
   * Load-bearing for two things that used to guess. `result.modelUsage` is a
   * map keyed by every model the turn touched, and side-calls (title
   * generation, summaries) put Haiku in there too — often FIRST, since the
   * order is insertion, not significance. So `Object.keys(modelUsage)[0]`
   * labelled an Opus turn as Haiku, and reading a context window off that
   * entry would report 200k for a 1M turn: the very bug being fixed, in a new
   * place. The SDK already says which model is primary; ask it instead.
   */
  primaryModel: string | null;
  /**
   * The uuid of the last main-conversation entry (assistant message or tool
   * result, not a subagent's, not a replay) seen this turn: where the turn
   * ends in Claude's own session, so a fork can be cut there (#387).
   */
  lastChainUuid?: string | null;
  /** The cwd the query runs in — where Claude files the session (#387). */
  cwd?: string;
}

/**
 * Whether a Claude CLI command line names backing session `id` as an EXACT
 * argv token — the forms the SDK emits (`--resume=<id>`, `--session-id=<id>`,
 * SDK 0.3.281) and their two-token spelling. A substring match would also hit
 * a process that merely mentions the id (a prompt, a log path). Exported for tests.
 */
export function argvNamesSession(args: string, id: string): boolean {
  const argv = args.split(/\s+/);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === `--resume=${id}` || a === `--session-id=${id}`) return true;
    if ((a === "--resume" || a === "--session-id") && argv[i + 1] === id) return true;
  }
  return false;
}

/**
 * Translate one SDKMessage from the Claude Agent SDK into zero or more
 * ProviderEvents.  Pure function — no I/O, no side-effects beyond calling
 * `emit` and updating the caller-owned `state`.  Extracted so it can be
 * unit-tested without spawning the SDK.
 */
export function translateSDKMessage(
  msg: SDKMessage,
  emit: (event: ProviderEvent) => void,
  providerId: string,
  state: TranslateState = { lastLocalCommandStderr: null, primaryModel: null },
  /** Session-scoped emitter — background-task events go HERE, never through
   *  `emit`, because they can fire between turns when the turn queue has no
   *  reader and would drop them unread. */
  emitSession?: (event: SessionScopedEvent) => void,
): void {
    if (msg.type === "assistant" || msg.type === "user") {
      const m = msg as { uuid?: string; parent_tool_use_id?: string | null; isReplay?: boolean };
      if (m.uuid && !m.parent_tool_use_id && !m.isReplay) state.lastChainUuid = m.uuid;
    }
    switch (msg.type) {
      case "assistant": {
        // Per-call LLM usage — split primary vs subagent for accurate ctx tracking.
        const assistantMsg = msg as unknown as {
          message: {
            id?: string;
            content: unknown;
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          };
          parent_tool_use_id: string | null;
        };
        const perCall = assistantMsg.message?.usage;
        if (perCall) {
          const callUsage: LLMCallUsage = {
            inputTokens: perCall.input_tokens ?? 0,
            cacheReadTokens: perCall.cache_read_input_tokens ?? 0,
            cacheCreationTokens: perCall.cache_creation_input_tokens ?? 0,
            outputTokens: perCall.output_tokens ?? 0,
          };
          // One message per content block, all of the same request: its id says so (#430).
          const requestId = assistantMsg.message.id;
          emit({
            type: "llm_call",
            usage: callUsage,
            isPrimary: assistantMsg.parent_tool_use_id === null,
            parentToolUseId: assistantMsg.parent_tool_use_id ?? null,
            ...(requestId ? { requestId } : {}),
          });
        }

        // Text content (tool_use blocks are handled via canUseTool → tool_start).
        // Tag with parent_tool_use_id so subagent text is never mistaken for
        // primary assistant output downstream (issue #82).
        const content = msg.message.content as unknown as Array<Record<string, unknown>>;
        const textParts: string[] = [];
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text as string);
          }
        }
        if (textParts.length > 0) {
          emit({
            type: "text_done",
            content: textParts.join(""),
            parentToolUseId: assistantMsg.parent_tool_use_id ?? null,
          });
        }
        break;
      }

      case "stream_event": {
        const streamMsg = msg as {
          event?: {
            type?: string;
            index?: number;
            content_block?: { type?: string };
            delta?: { type?: string; text?: string; thinking?: string };
          };
          parent_tool_use_id?: string | null;
        };
        const event = streamMsg.event;
        if (!event) break;
        // Subagent stream events carry the spawning tool call's id — tag every
        // text/thinking emission so consumers can keep them out of the primary
        // conversation (issue #82).
        const parentToolUseId = streamMsg.parent_tool_use_id ?? null;

        if (event.type === "content_block_start" && event.content_block?.type === "thinking") {
          // Signal a new thinking block — Session creates the message.
          emit({ type: "thinking_delta", content: "", blockIndex: event.index, parentToolUseId });
          break;
        }
        // Any other block (a tool call's input streams no text): the request's usage is still to come (#430).
        if (event.type === "content_block_start") {
          emit({ type: "model_output", parentToolUseId });
          break;
        }

        if (event.type === "content_block_delta" && event.delta) {
          if (event.delta.type === "text_delta" && event.delta.text) {
            emit({ type: "text_delta", content: event.delta.text, parentToolUseId });
          } else if (event.delta.type === "thinking_delta" && event.delta.thinking) {
            emit({ type: "thinking_delta", content: event.delta.thinking, blockIndex: event.index, parentToolUseId });
          }
          break;
        }

        if (event.type === "content_block_stop") {
          emit({ type: "thinking_done", blockIndex: event.index, parentToolUseId });
        }
        break;
      }

      case "result": {
        const r = msg as {
          subtype?: string;
          is_error?: boolean;
          num_turns?: number;
          result?: string;
          stop_reason?: string | null;
          total_cost_usd?: number;
          duration_ms?: number;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          modelUsage?: Record<
            string,
            {
              inputTokens?: number;
              outputTokens?: number;
              contextWindow?: number;
            }
          >;
        };
        // The primary model the SDK named at `init`, not the first key in
        // modelUsage: that map is keyed by every model the turn touched and
        // ordered by insertion, so a Haiku side-call routinely sits in front
        // of the model that did the work.
        const usageKeys = Object.keys(r.modelUsage ?? {});
        const model = state.primaryModel ?? usageKeys[0] ?? "unknown";
        // Limits as the BACKEND states them for that model. Authoritative:
        // codeoid otherwise guesses the window from a substring table that
        // goes stale every time a model ships (see context-windows.ts).
        const primaryUsage = r.modelUsage?.[model];
        const reportedWindow = primaryUsage?.contextWindow;
        // A zero-turn run means the assistant never ran — the prompt was
        // consumed and discarded (blocked slash-command expansion, rejected
        // input). The SDK reports this as `subtype: "success", is_error: false`,
        // so without this check it surfaces as a silently empty turn and no
        // retry/error path ever fires. Never let that pass as success.
        const zeroTurn = r.num_turns === 0;
        const zeroTurnError = zeroTurn
          ? `The agent produced no turn — the prompt was consumed without running. ${
              state.lastLocalCommandStderr ??
              "No cause was reported by the backend (check for a blocked slash-command expansion or rejected input)."
            }`
          : undefined;
        state.lastLocalCommandStderr = null;
        const sessionId = (msg as { session_id?: string }).session_id;
        const chainEnd = state.lastChainUuid;
        state.lastChainUuid = null;
        const normalized: NormalizedTurnResult = {
          providerId,
          model,
          inputTokens: r.usage?.input_tokens ?? 0,
          outputTokens: r.usage?.output_tokens ?? 0,
          cacheReadTokens: r.usage?.cache_read_input_tokens ?? 0,
          cacheCreationTokens: r.usage?.cache_creation_input_tokens ?? 0,
          totalCostUsd: r.total_cost_usd ?? 0,
          // The SDK prices its own turns; without a figure the session prices the tokens (#430).
          // A $0 with tokens spent isn't a price (a gateway or a model the CLI can't price): the session prices those (#430).
          ...(typeof r.total_cost_usd === "number" &&
          (r.total_cost_usd > 0 ||
            (r.usage?.input_tokens ?? 0) + (r.usage?.output_tokens ?? 0) + (r.usage?.cache_read_input_tokens ?? 0) + (r.usage?.cache_creation_input_tokens ?? 0) === 0)
            ? { costSource: "backend" as const }
            : {}),
          durationMs: r.duration_ms ?? 0,
          ...(typeof reportedWindow === "number" && reportedWindow > 0 ? { contextWindow: reportedWindow } : {}),
          stopReason: r.stop_reason ?? undefined,
          // Preserve `undefined` when the SDK didn't report — only force true.
          isError: zeroTurn ? true : r.is_error,
          errorMessage:
            zeroTurnError ??
            (r.subtype === "error_max_budget_usd"
              ? BUDGET_STOP_MESSAGE
              : r.subtype !== "success" && r.result
                ? r.result
                : undefined),
          // Only a turn that completed is a point to fork at: an errored one
          // (a context overflow) would carry the failure into the fork, and an
          // interrupted one can end mid tool call.
          // A turn the CLI ends "successfully" but flagged as an error carries
          // its notice (a usage limit, "API Error: …") as the result text.
          ...(r.is_error && r.subtype === "success" && typeof r.result === "string" && r.result
            ? { resultText: r.result }
            : {}),
          ...(sessionId && chainEnd && !zeroTurn && r.subtype === "success" && !r.is_error
            ? { nativeRef: { backingId: sessionId, ref: chainEnd, ...(state.cwd ? { dir: state.cwd } : {}) } }
            : {}),
        };
        emit({ type: "turn_done", result: normalized });
        // Stay warm — keep the queue open for the next turn.
        // The queue is closed in the consumer's finally block when the SDK loop ends.
        break;
      }

      case "system": {
        const subtype = (msg as { subtype?: string }).subtype;
        if (subtype === "init") {
          const init = msg as {
            mcp_servers?: { name: string; status: string }[];
            tools?: string[];
            model?: string;
          };
          // Remember which model is actually driving this turn — see
          // TranslateState.primaryModel for why the result map can't tell us.
          if (init.model) state.primaryModel = init.model;
          const servers: Record<string, string> = {};
          const tools: Record<string, string[]> = {};
          // Tool names carry the server's name as the CLI normalises it; key
          // them by the server's own name, as `servers` is. Two servers that
          // normalise alike can't be told apart: neither gets the tools.
          const byPrefix = new Map<string, string | null>();
          for (const s of init.mcp_servers ?? []) {
            servers[s.name] = s.status;
            tools[s.name] = [];
            const prefix = mcpToolPrefix(s.name);
            byPrefix.set(prefix, byPrefix.has(prefix) ? null : s.name);
          }
          // Longest first, so a server named `a__b` wins its tools over one named `a`.
          const prefixes = [...byPrefix.keys()].sort((a, b) => b.length - a.length);
          for (const t of init.tools ?? []) {
            if (!t.startsWith("mcp__")) continue;
            const rest = t.slice("mcp__".length);
            const known = prefixes.find((p) => rest.startsWith(`${p}__`));
            let server: string;
            if (known !== undefined) {
              const owner = byPrefix.get(known);
              if (owner === null || owner === undefined) continue;
              server = owner;
            } else {
              const sep = rest.indexOf("__");
              if (sep <= 0) continue;
              server = rest.slice(0, sep);
            }
            tools[server] ??= [];
            tools[server].push(t);
          }
          emit({ type: "mcp_init", servers, tools });
        } else if (subtype === "model_fallback" || subtype === "model_refusal_fallback") {
          // The CLI re-dispatched this turn to the configured fallbackModel
          // (primary overloaded / refused). The turn is now that model's, so
          // its label and its window must be too — otherwise a turn Haiku
          // served is recorded as Opus with Opus's 1M. The next turn's `init`
          // names the primary again, which restores it.
          const fb = (msg as { fallback_model?: string }).fallback_model;
          if (fb) state.primaryModel = fb;
        } else if (subtype === "api_retry") {
          const r = msg as { attempt?: number; retry_delay_ms?: number; error_status?: number | null };
          emit({ type: "api_retry", attempt: r.attempt, retryDelayMs: r.retry_delay_ms, errorStatus: r.error_status });
        } else if (subtype === "background_tasks_changed") {
          // Level signal: the FULL live set after any membership change,
          // REPLACE semantics (the SDK's own recommendation — a missed edge
          // cannot wedge a stale indicator). Session-scoped, so it goes to the
          // session listener, never the turn queue: it can fire between turns,
          // when the queue has no reader and would drop it unread.
          const r = msg as {
            tasks?: Array<{ task_id?: string; task_type?: string; description?: string; status?: string; ambient?: boolean }>;
          };
          emitSession?.({
            type: "background_tasks",
            tasks: (r.tasks ?? [])
              .filter((t) => typeof t.task_id === "string")
              .map((t) => ({
                id: t.task_id as string,
                kind: t.task_type ?? "task",
                description: t.description ?? "",
                status: t.status ?? "running",
                ...(t.ambient ? { ambient: true } : {}),
              })),
          });
        } else if (subtype === "task_notification") {
          // Edge signal: one task settled, with the outcome digest. This is
          // the event a session must be WOKEN with — it routinely arrives
          // after turn_done (the model deferred the work past its own turn),
          // which is exactly when the turn queue is closed. Observed live: a
          // session promised "I'll report when the three agents land" and the
          // landings were discarded unread.
          const r = msg as { task_id?: string; status?: string; summary?: string };
          if (typeof r.task_id === "string") {
            const status =
              r.status === "failed" || r.status === "stopped" ? r.status : "completed";
            emitSession?.({
              type: "background_task_settled",
              taskId: r.task_id,
              status,
              summary: r.summary ?? "(no summary reported)",
            });
          }
        }
        break;
      }

      case "user": {
        const content = (msg.message as { content?: unknown }).content;
        // Slash-command expansion failures arrive as a synthetic string-content
        // user message, NOT as an error. Stash it so a resulting zero-turn run
        // can report the real cause instead of "no assistant turn ran".
        if (typeof content === "string" && content.includes("<local-command-stderr>")) {
          state.lastLocalCommandStderr = decodeStderrEntities(
            content.replace(/<\/?local-command-stderr>/g, "").trim(),
          );
          break;
        }
        // tool_result blocks — close the matching tool call with real output.
        if (!Array.isArray(content)) break;
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type !== "tool_result") continue;
          const useId = typeof block.tool_use_id === "string" ? block.tool_use_id : null;
          if (!useId) continue;
          const output = extractToolResultText(block.content);
          const success = block.is_error !== true;
          emit({ type: "tool_complete", sdkToolUseId: useId, output, success, ...toolCompleteImages(block.content) });
        }
        break;
      }

      case "tool_progress": {
        const p = msg as { tool_name?: string; elapsed_time_seconds?: number };
        emit({ type: "tool_progress", toolName: p.tool_name, elapsedSeconds: p.elapsed_time_seconds });
        break;
      }

      case "rate_limit_event": {
        // SDKRateLimitInfo.resetsAt is epoch SECONDS (the CLI renders it with
        // `new Date(resetsAt * 1000)`); ProviderEvent carries milliseconds.
        const info = (msg as {
          rate_limit_info?: {
            status?: string;
            resetsAt?: number;
            rateLimitType?: string;
            isUsingOverage?: boolean;
            overageInUse?: boolean;
            overageStatus?: string;
          };
        }).rate_limit_info;
        const status = info?.status;
        if (status !== "allowed" && status !== "allowed_warning" && status !== "rejected") break;
        // The plan window is spent but extra usage (overage) is carrying the
        // requests: not a limit that stops the turn.
        const overage =
          info?.isUsingOverage === true ||
          info?.overageInUse === true ||
          info?.overageStatus === "allowed" ||
          info?.overageStatus === "allowed_warning";
        emit({
          type: "rate_limit",
          status,
          ...(overage ? { overage: true } : {}),
          ...(typeof info?.resetsAt === "number" && info.resetsAt > 0 ? { resetsAt: info.resetsAt * 1000 } : {}),
          ...(info?.rateLimitType ? { limitType: info.rateLimitType } : {}),
        });
        break;
      }
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The `skills/` tier of each session-scoped plugin dir — the extra roots that
 *  skillSandboxDirs / skillCommandAllowRules must scan alongside the user and
 *  project tiers when a pack is activated under `skillScope: "session"`. */
export function pluginSkillDirs(pluginDirs?: readonly string[]): string[] {
  return (pluginDirs ?? []).map((d) => join(d, "skills"));
}

/**
 * The directory a PreToolUse hook input says the call runs in, when it is
 * absolute: Claude's Bash keeps its cwd between calls (a `cd` in one call
 * moves the next), and the hook's `cwd` is where it is now. Null otherwise.
 */
export function hookShellCwd(input: { cwd?: unknown }): string | null {
  return typeof input.cwd === "string" && isAbsolute(input.cwd) ? input.cwd : null;
}

/**
 * Absolute directories the agent must be able to READ for skills to work,
 * beyond `cwd`.
 *
 * Running a skill's command and reading the files that command touches are two
 * independent gates, and they fail in that order — which is why this looked
 * unnecessary at first. Once skillCommandAllowRules got a command past the
 * permission gate, the next failure was the sandbox:
 *
 *   cat in '~/.codeoid/packs/ai-factory/skills/templates/requirement-template.md'
 *   was blocked. For security, Claude Code may only concatenate files from the
 *   allowed working directories for this session: '/…/highflame-zeroid'
 *
 * A pack installs skills as SYMLINKS (`~/.claude/skills/spec` →
 * `~/.codeoid/packs/<pack>/skills/spec`), and a skill's substitutions commonly
 * read a sibling in its own tree (`templates/`, `partials/`). The sandbox check
 * sees the RESOLVED real path, which lives outside the workdir, and denies it.
 * `settingSources: ["user"]` makes the SDK *discover* those skills, but
 * discovery is not access.
 *
 * The failure is silent and total: one blocked read aborts the WHOLE
 * slash-command expansion — a `|| fallback` in the same substitution does not
 * rescue it — so the turn never runs (#232 is the backstop that makes it
 * visible).
 *
 * Scope is deliberately tight: each skill's PARENT (the `…/skills` root holding
 * `templates/` and `partials/`), never the whole repo or pack it is symlinked
 * out of.
 */
export function skillSandboxDirs(skillsDirs: string[]): string[] {
  const dirs = new Set<string>();
  for (const skillsDir of skillsDirs) {
    let entries: string[];
    try {
      entries = readdirSync(skillsDir);
    } catch {
      continue; // tier not installed — nothing to widen
    }
    // The dir itself: covers non-symlinked skills and `<skillsDir>/templates`.
    try {
      dirs.add(realpathSync(skillsDir));
    } catch {
      /* unreadable — skip */
    }
    for (const name of entries) {
      try {
        // realpath resolves the pack symlink to its true location; the parent
        // is the `…/skills` root the sibling templates/partials live under.
        dirs.add(dirname(realpathSync(join(skillsDir, name))));
      } catch {
        /* dangling symlink or race — skip, never fail the turn */
      }
    }
  }
  return [...dirs];
}

/**
 * Decode the HTML entities the SDK uses in `<local-command-stderr>`.
 *
 * The stderr payload carrying a blocked skill command is HTML-escaped on that
 * channel, so a declaration like `` !`sh x 2>/dev/null` `` arrives as
 * `sh x 2&gt;/dev/null`. The rule recomputed from `SKILL.md` is the bare form,
 * and the two are compared by exact string equality, so decoding here is what
 * makes the approved command equal the declared one (#233). The set is closed
 * and small: `&` is decoded LAST so a doubly-escaped `&amp;gt;` resolves to
 * `&gt;` rather than being decoded twice into `>`. Both spellings of the
 * apostrophe are handled — `&apos;` is the XML-named form of `&#39;` and is not
 * emitted today, but decoding it costs nothing and keeps a future encoder
 * change from silently reintroducing the same mismatch.
 */
export function decodeStderrEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Verbatim `Bash(…)` allow rules for every shell substitution the installed
 * skills declare (#233).
 *
 * A `SKILL.md` may contain `` !`…` `` substitutions that run at slash-command
 * EXPANSION time — before the agent loop starts — to inject content into the
 * prompt. That phase has no approval path in a headless session: `canUseTool`
 * is not consulted pre-loop and there is no human at a terminal, so anything
 * not pre-allowed is hard-denied. One denial aborts the WHOLE expansion, and
 * the prompt is then consumed with nothing to run — which the SDK reports as
 * `subtype: "success", num_turns: 0` (#232). Silent and total.
 *
 * `options.allowedTools` governs that expansion-time check, so granting the
 * exact commands here fixes it in code — no mutation of the user's repo, no
 * asking anyone to hand-edit `.claude/settings.json`. (Note that a rule in
 * `settings.local.json` is silently ignored for this check; only
 * `settings.json` is read. Another reason to do it in code.)
 *
 * Rules are emitted VERBATIM — no wildcards, no prefix grants. Measured
 * behaviour: the checker splits compound commands and requires every part
 * allowed, OR one exact rule covering the whole string. The exact rule is
 * strictly least-privilege, so we use it: a skill gets the one command line it
 * declared and nothing else. Recomputed per query, so editing a skill can
 * never leave a stale grant behind.
 */
export function skillCommandAllowRules(skillsDirs: string[]): string[] {
  const rules = new Set<string>();
  for (const dir of skillsDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue; // tier not present (no user skills, or project has no .claude/skills)
    }
    for (const name of entries) {
      let md: string;
      try {
        md = readFileSync(join(dir, name, "SKILL.md"), "utf8");
      } catch {
        continue; // not a skill dir, dangling symlink, or unreadable — never fail the turn
      }
      // `!`<command>`` — a command containing a backtick can't be expressed in
      // this syntax, so `[^`]` is exact. Excluding \n matters: prose like
      // "…fails!`code`" would otherwise swallow everything up to the next
      // backtick ANYWHERE later in the file, turning paragraphs into "commands".
      for (const [, cmd] of md.matchAll(/!`([^`\n]+)`/g)) {
        const trimmed = cmd.trim();
        if (!trimmed) continue;
        // Prose that documents the `!` character itself (e.g. "the `!` suffix,
        // `x`") parses as a substitution. Require the first token to look like
        // an executable name so we grant less, not more. Under-granting is the
        // safe direction: it fails loudly via the zero-turn backstop (#232),
        // whereas an over-grant silently pre-approves a command for in-loop use.
        // `=` is allowed so an env-prefixed command (`FOO=1 ./run.sh`) — whose
        // first token is the assignment — isn't filtered out, which would leave
        // an approved grant permanently un-derivable and fail its retry.
        const argv0 = trimmed.split(/\s+/)[0] ?? "";
        if (!/^[A-Za-z0-9_./~=-]+$/.test(argv0)) continue;
        // A grant becomes a Claude permission rule, which also covers the
        // agent's own Bash tool — never derive one that is a wildcard or could
        // end early in the comma-joined rule list (#348; see the predicate).
        if (isUngrantableSkillCommand(trimmed)) continue;
        rules.add(`Bash(${trimmed})`);
      }
    }
  }
  return [...rules];
}

/**
 * Apply a per-call wall-clock `timeout` (ms) to external MCP servers so a hung
 * tool call (e.g. an unresponsive HTTP gateway) returns an SDK error instead of
 * silently stalling the turn. Only sets it when `ms > 0` and the server hasn't
 * already declared its own `timeout`, so explicit per-server values still win.
 * `timeout` is valid on every external (stdio/http/sse) McpServerConfig variant;
 * these all come from JSON, so we re-cast at the same boundary parseMcpServerConfig uses.
 */
export function withMcpToolTimeout(
  servers: Record<string, McpServerConfig>,
  ms: number,
): Record<string, McpServerConfig> {
  if (ms <= 0) return servers;
  const out: Record<string, McpServerConfig> = {};
  for (const [name, cfg] of Object.entries(servers)) {
    const obj = cfg as unknown as Record<string, unknown>;
    out[name] =
      typeof obj.timeout === "number"
        ? cfg
        : ({ ...obj, timeout: ms } as unknown as McpServerConfig);
  }
  return out;
}

/** Why a skill command was not run, by why its approval got no answer. */
function skillNoAnswer(reason: NonNullable<UiResponse["reason"]>, command: string, workdir: string | undefined): string {
  switch (reason) {
    case "dismissed":
      return "the approval was dismissed";
    case "timeout":
      return "the approval timed out";
    case "interrupted":
      return "the turn was interrupted before it was approved";
    case "withdrawn":
      return "the approval was withdrawn before it was answered";
    case "unattended":
      // Like `claude -p`: an unattended run (a pipeline phase) never prompts,
      // so a command must be allowed before the run (#348).
      return `it is not pre-approved, and this run is unattended — allow it with: codeoid skill allow ${shellQuote(command)}${
        workdir ? ` --workdir ${shellQuote(workdir)}` : ""
      }`;
  }
}

/** Single-quote for a POSIX shell, so a copied command line runs as shown. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Registry servers (external, non-builtin) for the claude backend as SDK
 *  McpServerConfigs — a native mount, since claude's SDK owns its MCP client.
 *  `${VAR}` env refs and a `bearerTokenEnv` are resolved against the daemon env
 *  here so secrets never live in config; tool calls gate via canUseTool. */
export function registryServersForClaude(registry: McpServerView | undefined): Record<string, McpServerConfig> {
  if (!registry) return {};
  const out: Record<string, McpServerConfig> = {};
  for (const spec of registry.forNativeMount("claude")) {
    const t = spec.transport;
    if (t.kind === "stdio") {
      out[spec.name] = {
        command: t.command,
        args: t.args,
        env: resolveEnvMap(t.env ?? {}, process.env),
      } as unknown as McpServerConfig;
    } else if (t.kind === "http") {
      const headers: Record<string, string> = { ...t.headers };
      if (t.bearerTokenEnv) {
        const tok = process.env[t.bearerTokenEnv];
        if (tok) headers.Authorization = `Bearer ${tok}`;
      }
      out[spec.name] = { type: "http", url: t.url, headers } as unknown as McpServerConfig;
    }
  }
  return out;
}

/** The stdio entries of a server map (a strict, isolated Claude bridges every HTTP one). */
function stdioOnly(servers: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  return Object.fromEntries(Object.entries(servers).filter(([, cfg]) => typeof (cfg as { command?: unknown }).command === "string"));
}

/** User servers minus those codeoid owns now — by URL: a server of the same
 *  name elsewhere (another workdir's, at another URL) is not codeoid's. */
export function withoutServers(servers: Record<string, McpServerConfig>, urls: readonly string[]): Record<string, McpServerConfig> {
  if (urls.length === 0) return servers;
  return Object.fromEntries(
    Object.entries(servers).filter(([, cfg]) => {
      const url = (cfg as { url?: unknown }).url;
      return !(typeof url === "string" && urls.includes(url));
    }),
  );
}

function loadUserMcpServers(workdir: string): Record<string, McpServerConfig> {
  try {
    const raw = readFileSync(join(homedir(), ".claude.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const cfg = parsed as Record<string, unknown>;
    const result: Record<string, McpServerConfig> = {};
    for (const [k, v] of Object.entries(safeServerMap(cfg.mcpServers))) result[k] = v;
    for (const [k, v] of Object.entries(safeServerMap(safeProjectServers(cfg.projects, workdir)))) result[k] = v;
    return result;
  } catch {
    return {};
  }
}

function safeProjectServers(projects: unknown, workdir: string): unknown {
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) return undefined;
  const project = (projects as Record<string, unknown>)[workdir];
  if (typeof project !== "object" || project === null || Array.isArray(project)) return undefined;
  return (project as Record<string, unknown>).mcpServers;
}

function safeServerMap(raw: unknown): Record<string, McpServerConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, McpServerConfig> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const server = parseMcpServerConfig(value);
    if (server) result[key] = server;
  }
  return result;
}

export function parseMcpServerConfig(value: unknown): McpServerConfig | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.command !== "string" && typeof obj.url !== "string") return null;
  if (obj.args !== undefined) {
    if (!Array.isArray(obj.args) || !obj.args.every((a) => typeof a === "string")) return null;
  }
  if (obj.env !== undefined) {
    if (typeof obj.env !== "object" || obj.env === null || Array.isArray(obj.env)) return null;
    if (!Object.values(obj.env as Record<string, unknown>).every((v) => typeof v === "string")) return null;
  }
  return obj as unknown as McpServerConfig;
}

/**
 * Build the environment handed to the spawned Claude Code subprocess.
 *
 * SECURITY (GHSA-38vh vector 3): the SDK `query()` is otherwise spawned with no
 * `env`, so the CLI — and its Bash tool, hooks, and stdio MCP servers — inherit
 * the daemon's FULL `process.env`, including secrets `loadDotEnv` writes there
 * (`TELEGRAM_BOT_TOKEN`, `CODEOID_API_KEY` = the root ZeroID key, provider keys,
 * `GOOGLE_CLIENT_SECRET`). Any attached user or prompt-injected agent could
 * `env` its way to the control-channel token. We pass an explicit ALLOWLIST
 * instead: only the vars the CLI legitimately needs to run and authenticate.
 *
 * Allowlisted: system/runtime essentials (PATH, HOME, locale, TMPDIR, proxy +
 * TLS trust), plus every `ANTHROPIC_*` / `CLAUDE_*` var (the CLI's own auth +
 * config namespace). Deployments on a non-Anthropic model backend (Bedrock /
 * Vertex) can extend the allowlist via `CODEOID_AGENT_ENV_ALLOW` (comma-
 * separated names) without reopening the hole for unrelated secrets.
 *
 * `gatewayCredential` re-points a Highflame-gateway launch at the session's own
 * identity instead of the sandbox badge Forge wired in (forge#111) — see
 * `withGatewayCredential`, which is a no-op on every other deployment.
 *
 * Pure + exported for unit testing.
 */
/**
 * The model and fallback to hand the CLI, through the account's own naming.
 * Two ids can name one model there (a Bedrock account maps a whole family to
 * one alias), and the SDK refuses a fallback equal to the model — so then the
 * fallback is dropped: it would be the same model anyway.
 */
export function modelOptions(
  model: string | undefined,
  fallbackModel: string | undefined,
  account: { model(m: string): string } | null,
): { model?: string; fallbackModel?: string } {
  const m = model ? (account ? account.model(model) : model) : undefined;
  const f = fallbackModel ? (account ? account.model(fallbackModel) : fallbackModel) : undefined;
  return { ...(m ? { model: m } : {}), ...(f && f !== m ? { fallbackModel: f } : {}) };
}

export function buildAgentEnv(
  base: Record<string, string | undefined> = process.env,
  opts: { gatewayCredential?: string } = {},
): Record<string, string> {
  // The CLI's own namespaces (auth token, base url, model, feature flags)
  // plus POSIX locale categories (LC_ALL, LC_CTYPE, …). Shared basics +
  // CODEOID_AGENT_ENV_ALLOW come from buildSubprocessEnv.
  const env = buildSubprocessEnv({ prefixes: ["ANTHROPIC_", "CLAUDE_", "LC_"] }, base);
  return withGatewayCredential(env, opts.gatewayCredential);
}

/**
 * `CDPATH=` (empty: bash then looks a bare name up in the cwd only) on the
 * CLI's env, after everything else: its Bash tool inherits it, and the shell
 * snapshot it sources carries functions, options and aliases, not
 * variables. So `cd .codeoid && cat config.json` goes where the shell
 * reader (#431) places it, under the cwd, and a credential read is judged
 * where it really is. A project's `.claude/settings.json` `env` can still
 * set one: shell judgement is best effort (#448).
 */
export function withShellBasics(env: Record<string, string>): Record<string, string> {
  return { ...env, CDPATH: "" };
}

/**
 * The CLI's own "this session is a fork of one still running" signal, set
 * on a codeoid fork's queries and removed from every other session's.
 *
 * Resuming a session, the CLI reconciles the background work it records.
 * Under the SDK an agent launched with no completion on record is reported:
 * its result delivered to the model if one was saved, or the model told to
 * relaunch it. A fork's session holds the PARENT's launches (a native fork
 * copies them, toolUseResult and all), so the fork took the parent's agents
 * over. With `CLAUDE_CODE_RESUME_SOURCE_ALIVE` set, the CLI reconciles only
 * what was recorded after the boundary it carries — the fork's own work.
 * A project's `.claude/settings.json` `env` can still set or clear it
 * (fork-isolation.ts names that limit).
 *
 * The boundary-only form (just the ISO time), not the CLI's
 * `<sessionId>|<boundary>|<parentSessionId>` one: without a session id it
 * applies to whichever session the query resumes, and a rewind or switch
 * inside the fork resumes a NEW backing (a native re-fork) that still holds
 * the parent's launches, all from before the boundary. It also makes the CLI
 * skip copying its file-history backups to the resumed session, which codeoid
 * doesn't use (it has its own checkpoints).
 *
 * Removed when there is no boundary: CLAUDE_* passes through from the
 * daemon's environment, and a daemon started inside a forked Claude Code
 * session would otherwise hand that session's boundary to every session.
 */
export function withForkBoundary(env: Record<string, string>, boundaryAt: string | undefined): Record<string, string> {
  const { CLAUDE_CODE_RESUME_SOURCE_ALIVE: _inherited, ...rest } = env;
  return boundaryAt ? { ...rest, CLAUDE_CODE_RESUME_SOURCE_ALIVE: boundaryAt } : rest;
}

/**
 * The CLI refused a stopTask because the task isn't running: "Task <id> is
 * not running (status: completed)" once it finished, "No task found with ID:
 * <id>" once it's gone. Only a terminal status counts: one still on its way
 * (pending, or any status this list doesn't know) may yet run.
 */
export function isTaskNotRunningError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bis not running \(status: (?:completed|failed|killed|stopped)\)/.test(msg) || /\bNo task found with ID: /.test(msg);
}

/** What a fork's refusal reads of a tool call (#refuseForeignCall): the hook's input, or canUseTool's. */
type ForeignCallInput = Pick<PreToolUseHookInput, "tool_name" | "tool_input" | "agent_id">;

/** The tools that stop a background task: TaskStop, and the names it had before. */
const STOP_TASK_TOOLS: ReadonlySet<string> = new Set(["TaskStop", "KillShell", "KillBash"]);

/**
 * The task a stop-task call names (`task_id`, or the older `shell_id`), or
 * undefined for none: empty, or with whitespace around it. Never trimmed: the
 * id checked must be the id the CLI acts on, and what the CLI makes of a
 * padded one isn't known, so a fork refuses it.
 */
export function stopTaskTarget(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const { task_id, shell_id } = input as { task_id?: unknown; shell_id?: unknown };
  const target = typeof task_id === "string" ? task_id : typeof shell_id === "string" ? shell_id : undefined;
  if (!target || target !== target.trim()) return undefined;
  return target;
}

/** How often a foreign agent's refused calls are audited after its first (#shouldAuditForeignDeny). */
const FOREIGN_DENY_AUDIT_INTERVAL_MS = 60_000;

export function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image]");
    } else if (typeof block.text === "string") {
      parts.push(block.text as string);
    }
  }
  return parts.join("\n");
}


/** codeoid's effort scale on the Agent SDK's (#417): it has no Minimal, so that is Low. */
function claudeEffort(effort: Exclude<EffortLevel, "off">): "low" | "medium" | "high" | "xhigh" | "max" {
  return effort === "minimal" ? "low" : effort;
}

/**
 * The query options for a thinking effort (#417). Thinking stays adaptive,
 * with readable summaries (see the comment where it's used); Off disables it.
 */
export function claudeEffortOptions(effort: EffortLevel | undefined): {
  thinking: { type: "adaptive"; display: "summarized" } | { type: "disabled" };
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
} {
  if (effort === "off") return { thinking: { type: "disabled" } };
  const thinking = { type: "adaptive" as const, display: "summarized" as const };
  return effort ? { thinking, effort: claudeEffort(effort) } : { thinking };
}

/** One of the SDK's model rows as a catalog entry, with the efforts the model takes (#417). */
export function claudeCatalogEntry(m: {
  value: string;
  displayName: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}): CatalogEntry {
  // Off (thinking disabled) is always there; the levels are the model's own.
  // A model that doesn't say which levels it takes leaves them unknown.
  const levels = m.supportedEffortLevels?.filter((l): l is EffortLevel => (EFFORT_LEVELS as readonly string[]).includes(l));
  const efforts: EffortLevel[] | undefined = m.supportsEffort === false ? ["off"] : levels ? ["off", ...levels] : undefined;
  return {
    value: m.value,
    displayName: m.displayName,
    ...(m.description ? { description: m.description } : {}),
    ...(efforts ? { efforts } : {}),
  };
}

/**
 * The PreToolUse hook's decision for a file-tool write into what the OS
 * sandbox holds read-only (#448: held-writes.ts `heldWriteOf`): `ask`,
 * so it reaches codeoid's gate past any allow rule; null for one that
 * writes none. A judgement that throws asks.
 */
export function heldWriteDecision(
  input: PreToolUseHookInput,
  workdir: string,
  addedDirs: readonly string[] = [],
): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "ask"; permissionDecisionReason: string } } | null {
  let reason: string;
  try {
    const held = heldWriteOf(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, workdir, protectedWriteTargets(workdir, undefined, addedDirs));
    if (!held) return null;
    reason = heldWriteReason(held);
  } catch {
    reason = "codeoid couldn't tell whether this write reaches what the sandbox holds read-only, so it needs the owner's approval.";
  }
  return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask", permissionDecisionReason: reason } };
}

/**
 * The dirs a sandboxed session's file tools may read for its skills (#448
 * round 8, hostReadable): the user tier's and the session plugins' skills
 * (`skillSandboxDirs`: where each links to), never one in a credential
 * store. The workspace's own tier is readable already, and a link there is
 * the repository's to plant.
 */
export function skillReadableDirs(pluginDirs?: readonly string[]): string[] {
  const home = homedir();
  const stores = HOME_CREDENTIAL_PATHS.map((rel) => join(home, rel));
  return skillSandboxDirs([join(home, ".claude", "skills"), ...pluginSkillDirs(pluginDirs)]).filter(
    (d) => !stores.some((c) => d === c || d.startsWith(`${c}/`)),
  );
}

/**
 * The PreToolUse hook's decision for a file tool beyond what the session's
 * sandbox allows its commands (#448 rounds 8, 9, sandbox/host-file-tools.ts),
 * taken in autonomous mode: `ask`, so it reaches codeoid's gate past any
 * allow rule (the CLI allows a read in the workdir or an added dir itself),
 * which refuses it; null for one within, the CLI's own context files
 * (`own`, host-files.ts) included. A judgement that throws asks.
 */
export function hostFileDecision(
  input: PreToolUseHookInput,
  workdir: string,
  sandbox: Pick<SandboxRuntime, "spec" | "plan" | "claudeTemp" | "provider">,
  readable: readonly string[],
  own: BackendHostFiles = {},
): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "ask"; permissionDecisionReason: string } } | null {
  let reason: string;
  try {
    const breach = hostFileToolBreach(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, {
      bounds: hostToolBoundsFor(sandbox, "claude", readable, own),
      workdir,
      cwd: hookShellCwd(input),
    });
    if (!breach) return null;
    reason = hostFileBreachReason(breach);
  } catch {
    reason = "codeoid couldn't tell whether this call stays within what the session's sandbox allows.";
  }
  return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask", permissionDecisionReason: reason } };
}

/**
 * The Claude CLI's own worktree tools (#448 round 6). EnterWorktree checks a
 * worktree out from HEAD under `.claude/worktrees/` and moves the session
 * there, re-rooting the CLI's project settings at it; HEAD may carry settings
 * (hooks) an agent committed from inside the sandbox. ExitWorktree moves the
 * session back to where it was before it entered, which can be another
 * worktree.
 */
export const CLI_WORKTREE_TOOLS: ReadonlySet<string> = new Set(["EnterWorktree", "ExitWorktree"]);

export const CLI_WORKTREE_DENY =
  "Refused in a sandboxed session: use codeoid's --worktree; the CLI's own worktrees aren't sandboxed " +
  "(a worktree checked out from HEAD carries whatever project settings were committed, hooks included).";

/**
 * The PreToolUse hook's (and canUseTool's) refusal of the CLI's own worktree
 * tools while the session is sandboxed (#448 round 6), or null. The CLI runs
 * EnterWorktree without asking canUseTool, so the hook is where it's stopped.
 */
export function cliWorktreeDecision(
  toolName: unknown,
  sandboxed: boolean,
): { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } } | null {
  if (!sandboxed || typeof toolName !== "string" || !CLI_WORKTREE_TOOLS.has(toolName)) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny", permissionDecisionReason: CLI_WORKTREE_DENY } };
}

/** What the running query's OS sandbox was built from (#448): a change rebuilds it. */
export function sandboxFingerprint(rt: SandboxRuntime | null): string {
  if (!rt) return "";
  const { sessionId: _id, ...spec } = rt.spec;
  return JSON.stringify({ provider: rt.provider.id, kind: rt.plan.kind, spec });
}

/**
 * The query options that put a session's commands in its OS sandbox (#448):
 * the SDK's `sandbox` (Claude Code's own, codeoid's policy) on a local OS
 * provider, its CLI and its commands each with temp dirs of their own
 * and the toolchains' caches in the sandbox's cache dir for its sandboxed
 * commands only (`env`: claudeNativeEnv); or a spawner that starts the whole CLI inside the
 * session's sandbox (Docker) in a private copy of its config dir
 * (backend-home.ts), the handle it opens given to `track` (the caller
 * closes it when the query is replaced). Nothing when the sandbox is off or
 * unavailable: Session says so, and refuses an autonomous or unattended turn.
 */
export function claudeSandboxOptions(
  rt: SandboxRuntime | null,
  env: Record<string, string | undefined>,
  workdir: string,
  track?: (handle: SandboxHandle) => void,
): { sandbox?: SandboxSettings; spawnClaudeCodeProcess?: (o: SpawnOptions) => SpawnedProcess; env?: Record<string, string | undefined> } {
  if (!rt) return {};
  if (rt.plan.kind === "native") {
    const temp = rt.claudeTemp();
    // The CLI's own git (its `git status` at every start) runs inside the sandbox too (git-shim.ts).
    return { sandbox: claudeSandboxSettings(rt, env, temp), env: claudeNativeEnv(rt.spec, temp, env, rt.gitShim("the Claude CLI")) };
  }
  if (rt.plan.kind !== "process") return {};
  let handle: SandboxHandle | null = null;
  let configDir = "";
  return {
    spawnClaudeCodeProcess: (o: SpawnOptions): SpawnedProcess => {
      if (!handle) {
        const home = o.env.HOME || homedir();
        const source = o.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
        // With CLAUDE_CONFIG_DIR set the CLI reads `.claude.json` from there: the user's own, copied in.
        const own = preparePrivateHome(source, rt.privateHome("claude"), CLAUDE_HOME_LAYOUT, {
          state: rt.stateDir("claude"),
          ...(o.env.CLAUDE_CONFIG_DIR ? {} : { extraFiles: { ".claude.json": join(home, ".claude.json") } }),
        });
        configDir = own.home;
        // Closed when the query is replaced or torn down: a login the CLI refreshed is written back then.
        handle = withLoginsSynced(rt.openSync(own.writable, { readable: [...own.readable, ...programLocations(o.command, [])] }), own, rt.warn);
        track?.(handle);
      }
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(o.env)) if (v !== undefined) childEnv[k] = v;
      childEnv.CLAUDE_CONFIG_DIR = configDir;
      const child = handle.spawn(o.command, o.args, { cwd: o.cwd ?? workdir, env: childEnv });
      o.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
      return child;
    },
  };
}
