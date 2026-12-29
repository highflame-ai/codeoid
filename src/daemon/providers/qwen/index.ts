/**
 * QwenProvider — Alibaba's Qwen Code as a codeoid backend, driven in-process
 * through `@qwen-code/sdk`.
 *
 * Shape follows ClaudeProvider, not the ACP providers: the Qwen SDK is a
 * deliberate clone of the Claude Agent SDK (`query({prompt, options})`,
 * `createSdkMcpServer()`, `tool()`), so the warm-loop model — one long-running
 * query per codeoid session, fed by an AsyncQueue of user messages — maps
 * across directly. qwen-code also speaks ACP (`qwen --acp`), but that path has
 * no in-process MCP mount and no typed auth selection, so the SDK wins.
 *
 * Auth (both paths, selected by `authType`):
 *   - `qwen-oauth` — a qwen.ai subscription already logged in under `~/.qwen`.
 *     Tokens never transit codeoid; HOME is in the subprocess env basics.
 *   - `openai`     — the OpenAI-compatible key path: `OPENAI_API_KEY` plus a
 *     base URL. Note that a Model Studio *plan* key (`sk-sp-…`) is rejected by
 *     the standard DashScope host and needs the `bailian-plan-intl` gateway —
 *     see QWEN_BASE_URL_PRESETS.
 *   Omit `authType` and we auto-detect: OAuth creds on disk win, else the key.
 *
 * Two deliberate divergences from ClaudeProvider, both forced by the SDK:
 *
 *   1. Tool correlation. Qwen's `canUseTool` receives only `{signal,
 *      suggestions}` — there is no `toolUseID` like the Claude SDK passes, so
 *      the id has to come from the assistant message's `tool_use` block. See
 *      #matchPendingTool.
 *   2. Subprocess env. The SDK spawns with `{...process.env, ...options.env}`
 *      (a MERGE, where the Claude SDK replaces), so an allowlist alone leaks
 *      the daemon's secrets. buildQwenEnv() blanks the rest — see its docs.
 */

import { toolCompleteImages } from "../../tool-images.js";
import type { McpTenant } from "../../mcp/oauth.js";
import { allowedMcpNames } from "../acp/index.js";
import { query, type Query, type SDKMessage, type SDKUserMessage } from "@qwen-code/sdk";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { AsyncQueue } from "../../async-queue.js";
import type { Store } from "../../store.js";
import { buildMemoryMcpServer, MEMORY_TOOL_NAMES, type MemoryEngine } from "../../memory/index.js";
import type { McpServerView } from "../../mcp/registry.js";
import { McpProxyLease, type McpProxyMount } from "../../mcp/proxy.js";
import { resolveEnvMap } from "../../mcp/types.js";
import { FLEET_TOOL_NAMES } from "../../fleet.js";
import { resolveQwenBaseUrl, type CodeoidConfig } from "../../../config.js";
import type { AuthContext, EffortLevel } from "../../../protocol/types.js";
import type {
  ModelInfo,
  NormalizedTurnResult,
  ProviderEvent,
  SessionProvider,
  TurnOpts,
  TurnRun,
  CatalogEntry,
} from "../interface.js";
import { renderHistorySeed, type CanonicalTurn, type HistorySeedResult } from "../canonical.js";
import { buildQwenEnv, withExtraEnv } from "../env.js";
import type { LLMCallUsage } from "../../context-math.js";
import type { ResolvedAccount } from "../../accounts.js";
import { qwenAccountEnv } from "../../account-apply.js";
import { preparePrivateHome, QWEN_HOME_LAYOUT, withLoginsSynced } from "../../sandbox/backend-home.js";
import { programLocations } from "../../sandbox/policy.js";
import type { PullRequestHandler } from "../../sandbox/pull-request-tools.js";
import { buildSandboxMcpServer, type RequestDirectoryInput, SANDBOX_MCP_SERVER_NAME } from "../../sandbox/request-directory.js";
import type { SandboxRuntime } from "../../sandbox/session-sandbox.js";
import type { SandboxHandle } from "../../sandbox/types.js";

/** Where qwen-code persists a qwen.ai subscription login. */
const QWEN_OAUTH_CREDS = join(homedir(), ".qwen", "oauth_creds.json");

/** A tool call the model asked for, awaiting its approval + result. */
interface PendingTool {
  id: string;
  name: string;
  input: Record<string, unknown>;
  approvalId: string;
  /** True once the approval gate has consumed this entry. */
  gated: boolean;
}

export interface QwenProviderInit {
  /** The session's OS sandbox while on (ProviderSessionInit.sandbox, #448): the CLI the SDK spawns starts inside it. */
  sandbox?: () => SandboxRuntime | null;
  sessionId: string;
  /** Persisted backing id from Store, or the session id itself on first run. */
  initialBackingId: string;
  /** Tenant-scoped memory workspace id (computed once by Session). */
  workspaceId: string;
  /** The session's tenant — whose credentials an OAuth MCP server uses. */
  tenant?: McpTenant;
  store: Store;
  memory?: MemoryEngine;
  /** codeoid_fleet MCP server — conductor sessions only. */
  fleet?: { type: "sdk"; name: string; instance: unknown };
  /** The sandbox's `request_directory`, decided by the session (sandbox/request-directory.ts): mounted in-process. */
  requestDirectory?: (input: RequestDirectoryInput) => Promise<string>;
  /** The session's handler for the pull request tools (sandbox/pull-request-tools.ts); undefined: it has no remote to open one on. Asked at each build. */
  pullRequests?: () => PullRequestHandler | undefined;
  /** The daemon's OAuth MCP relay (#396): how this backend reaches the
   *  registry's OAuth servers without holding their tokens. */
  mcpProxy?: McpProxyMount;
  /** Cross-backend MCP registry — mounted natively (qwen owns its MCP client). */
  mcpRegistry?: McpServerView;
  config?: CodeoidConfig;
  /**
   * This session's account for the backend, resolved when its query is
   * built (accounts.ts); null = the daemon's own login. Throws when the
   * chosen account can't be used — the turn fails, never another credential.
   */
  resolveAccount?: () => ResolvedAccount | null;
  onModels?: (models: ReadonlyArray<CatalogEntry>) => void;
  /** Caller env for the child process (ProviderSessionInit.extraEnv), merged last via withExtraEnv. */
  extraEnv?: Readonly<Record<string, string>>;
}

export class QwenProvider implements SessionProvider {
  /**
   * qwen-code's SDK path assigns `updatedInput` to `request.args` but executes
   * the invocation it built from the ORIGINAL args before asking (it never
   * rebuilds it), so a rewrite does not apply (#367).
   */
  readonly appliesToolInputRewrite = false;
  readonly id = "qwen";
  readonly displayName = "Qwen Code (Alibaba)";

  onRecoveryNeeded: ((content: string) => void) | undefined;

  #backingId: string;
  #hasQueried = false;
  #init: QwenProviderInit;

  #query: Query | null = null;
  #abortController: AbortController | null = null;
  #inputQueue: AsyncQueue<SDKUserMessage> | null = null;
  #consumerTask: Promise<void> | null = null;
  #currentTurnQueue: AsyncQueue<ProviderEvent> | null = null;
  #builtSystemPromptAppend = "";
  /** Fingerprint of the account the running query was built with ("" = the daemon's own). */
  #builtAccount = "";
  /** The thinking effort the live query runs at (#417); "" = the SDK's default. */
  #builtEffort = "";
  /** The OS sandbox the running query's CLI starts in (#448): closed when the query is replaced. */
  #sandboxHandle: SandboxHandle | null = null;
  /** Bumped on every (re)build so an orphaned consumer can't clobber the new loop. */
  #loopGeneration = 0;

  #currentCanUseTool: TurnOpts["canUseTool"] | null = null;
  #currentSender: AuthContext | null = null;
  #pendingHistorySeed: string | null = null;

  /** In-flight tool calls, oldest first — see #matchPendingTool. */
  #pendingTools: PendingTool[] = [];
  /** Subagent ids seen this session, so subagent_start fires exactly once. */
  #seenSubagents = new Set<string>();
  /** Model the live loop was built with — the turn_done attribution fallback. */
  #currentModel: string | null = null;
  /** Resolved gateway URL + credential path of the live loop — see #loadCatalog. */
  #currentBaseUrl: string | null = null;
  #currentAuthType: "openai" | "qwen-oauth" | null = null;
  /** The key the running query was built with — the catalog asks with the same one, never the daemon's for an account's endpoint. */
  #currentApiKey: string | null = null;
  /** The running query is on a named account: its catalog isn't the backend's to publish. */
  #onAccount = false;
  /** Guards backing-session recovery to one attempt — see the consumer's catch. */
  #backingRecoveryAttempted = false;
  /** Last content pushed to the CLI, replayed if recovery fires. */
  #lastPushedContent: string | null = null;

  constructor(init: QwenProviderInit) {
    this.#backingId = coerceBackingId(init.initialBackingId, init.sessionId);
    this.#init = init;
    this.#proxy = new McpProxyLease(
      init.mcpProxy,
      init.tenant ? { tenant: init.tenant, sessionId: init.sessionId, backendId: this.id, ...(init.mcpRegistry ? { view: init.mcpRegistry } : {}) } : null,
    );
  }

  /** This backend's proxy token for the registry's OAuth servers. */
  readonly #proxy: McpProxyLease;

  // ── Public accessors ──────────────────────────────────────────────────────

  get backingSessionId(): string {
    return this.#backingId;
  }
  get queuedMessages(): number {
    return this.#inputQueue?.size ?? 0;
  }
  get hasQueried(): boolean {
    return this.#hasQueried;
  }
  /** Memory recall tools ride the in-process MCP mount whenever memory is wired. */
  get supportsMemoryTools(): boolean {
    return this.#init.memory != null;
  }

  setHasQueried(value: boolean): void {
    this.#hasQueried = value;
  }

  resetToNewSession(newBackingId: string): void {
    // A fresh backing session starts from nothing: a seed queued for the
    // previous one (a backend switch, a rewind) must not ride along (#355).
    this.#pendingHistorySeed = null;
    this.#backingId = coerceBackingId(newBackingId, this.#init.sessionId);
    this.#hasQueried = false;
    this.#pendingTools = [];
    this.#seenSubagents.clear();
    this.#backingRecoveryAttempted = false;
    this.#lastPushedContent = null;
  }

  // ── AgentProvider ─────────────────────────────────────────────────────────

  runTurn(opts: TurnOpts): TurnRun {
    // A new turn's usage starts from nothing, whatever an interrupted one left (#430).
    if (this.#translateState) this.#translateState.turnUsage = undefined;
    this.#seenSubagents.clear();
    this.#currentCanUseTool = opts.canUseTool;
    this.#currentSender = opts.sender ?? null;

    this.#ensureQueryLoop(opts);

    this.#currentTurnQueue?.close();
    const turnQueue = new AsyncQueue<ProviderEvent>();
    this.#currentTurnQueue = turnQueue;

    let userMessage = opts.userMessage;
    if (this.#pendingHistorySeed && userMessage) {
      userMessage = `${this.#pendingHistorySeed}\n\n${userMessage}`;
      this.#pendingHistorySeed = null;
    }
    if (userMessage) this.#push(userMessage);

    return {
      events: turnQueue,
      interrupt: async () => {
        // Deliberately NOT `Query.interrupt()`: qwen-code's handler aborts a
        // session-wide controller it never resets, so the CLI dies on its next
        // stdin read with "exited with code 1" — which the consumer mistakes for
        // a missing backing session and "recovers" by replaying the last prompt
        // into a fresh session. Net effect: Stop restarted the task from scratch.
        // A hard abort marks our controller aborted (no recovery), and the next
        // send rebuilds the loop with `resume`, keeping context.
        this.#abortController?.abort();
        this.#inputQueue?.close();
        this.#pendingTools = [];
      },
      // The Qwen SDK's SDKUserMessage has no priority/shouldQuery fields, so a
      // mid-turn push is just another queued user message.
      pushMidTurn: (content) => this.#push(content),
    };
  }

  seedFromHistory(history: readonly CanonicalTurn[], opts?: { maxChars?: number }): HistorySeedResult {
    const seed = renderHistorySeed(history, { maxChars: opts?.maxChars });
    this.#pendingHistorySeed = seed.text.length > 0 ? seed.text : null;
    return seed;
  }

  seedText(block: string): void {
    this.#pendingHistorySeed = block.length > 0 ? block : null;
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.#loadCatalog();
  }

  /**
   * The model catalog, unioned from both sources it can come from.
   *
   * qwen-code's `getAvailableModels()` is NOT a catalog fetch — it returns
   * `modelRegistry.getModelsForAuthType(currentAuthType)`, an in-memory
   * registry seeded once at construction from (a) the hardcoded
   * `QWEN_OAUTH_MODELS` (a single entry, `coder-model`) for `qwen-oauth` and
   * (b) the user's `modelProviders` setting for every other authType. Under
   * `authType: "openai"` with no `modelProviders` declared it returns `[]`,
   * which is why the picker used to render empty against a gateway serving a
   * dozen models: qwen-code never asks the gateway what it hosts.
   *
   * So on the `openai` path we ask the gateway ourselves — it is an
   * OpenAI-compatible endpoint, so `GET /models` is authoritative and stays
   * current as the provider adds models. The registry is still unioned in
   * (rather than replaced) because it carries real display labels, and because
   * `qwen-oauth` has a dynamic base URL and no key to present, so HTTP is not
   * an option there and the registry is the only source.
   *
   * Everything the endpoint reports is returned. The response carries only
   * `{id, object, created, owned_by}` — no modality field — so filtering
   * non-chat entries (image/audio models) would mean pattern-matching ids,
   * which is exactly the kind of hardcoded list this method exists to remove.
   */
  async #loadCatalog(): Promise<ModelInfo[]> {
    const registry = this.#query
      ? await this.#query
          .getAvailableModels()
          .then(normalizeModelCatalog)
          .catch(() => [] as ModelInfo[])
      : [];

    if (this.#currentAuthType !== "openai") return registry;

    const baseUrl = this.#currentBaseUrl ?? process.env.OPENAI_BASE_URL;
    const apiKey = this.#currentApiKey;
    if (!baseUrl || !apiKey) return registry;

    try {
      const live = await fetchOpenAiModelCatalog(baseUrl, apiKey);
      return unionCatalogs(live, registry);
    } catch (err) {
      // A catalog fetch is best-effort: the session still runs on the
      // configured model, only the picker is poorer for it.
      console.error(
        `[qwen-provider ${this.#init.sessionId.slice(0, 8)}] model catalog fetch failed (${
          err instanceof Error ? err.message : String(err)
        }) — falling back to the qwen-code registry`,
      );
      return registry;
    }
  }

  /** A new thinking effort on the running query, live (#417); back to the default needs a fresh query (next turn). */
  async applyEffort(effort: EffortLevel | null): Promise<boolean> {
    if (!this.#query || !this.#consumerTask || effort === null) return false;
    const applied = await this.#query.setEffort(qwenEffort(effort));
    if (applied) this.#builtEffort = effort;
    return applied;
  }

  async dispose(): Promise<void> {
    await this.teardown();
  }

  async teardown(): Promise<void> {
    this.#inputQueue?.close();
    this.#abortController?.abort();
    // The CLI's sandbox goes with it (#448).
    void this.#sandboxHandle?.close();
    this.#sandboxHandle = null;
    if (this.#query) {
      try {
        await this.#query.close();
      } catch {
        /* already closed */
      }
    }
    if (this.#consumerTask) {
      try {
        await this.#consumerTask;
      } catch {
        /* consumer handles its own errors */
      }
    }
    this.#currentTurnQueue?.close();
    this.#currentTurnQueue = null;
    this.#inputQueue = null;
    this.#consumerTask = null;
    this.#query = null;
    this.#abortController = null;
    this.#proxy.revoke();
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  #push(content: string): void {
    if (!this.#inputQueue) {
      console.error(
        `[qwen-provider ${this.#init.sessionId.slice(0, 8)}] push without active queue — dropping`,
      );
      return;
    }
    try {
      this.#lastPushedContent = content;
      this.#inputQueue.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: this.#backingId,
      } as SDKUserMessage);
    } catch (err) {
      console.error(
        `[qwen-provider] push failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #emit(event: ProviderEvent): void {
    try {
      this.#currentTurnQueue?.push(event);
    } catch {
      // Queue may be closed if the turn ended early — ignore.
    }
  }

  #ensureQueryLoop(opts: TurnOpts): void {
    const desiredAppend = opts.systemPromptAppend ?? "";
    // Resolved per query build; throws (failing the turn) when the chosen
    // account can't be used. A changed account rebuilds and resumes.
    const account = this.#init.resolveAccount?.() ?? null;
    const desiredAccount = account?.fingerprint ?? "";
    if (this.#consumerTask && this.#inputQueue && !this.#inputQueue.closed) {
      // The SDK fixes the system prompt at query construction, so a changed
      // append (before_turn hooks, refreshed memory index) needs a rebuild.
      // The fresh query RESUMES the same backing session, so nothing is lost.
      if (this.#builtSystemPromptAppend === desiredAppend && this.#builtAccount === desiredAccount && this.#builtEffort === (opts.effort ?? "")) return;
      // A changed effort that setEffort couldn't take (back to the default) rebuilds too (#417).
      const what =
        this.#builtSystemPromptAppend !== desiredAppend ? "systemPromptAppend" : this.#builtAccount !== desiredAccount ? "account" : "thinking effort";
      console.log(`[qwen-provider ${this.#init.sessionId.slice(0, 8)}] ${what} changed — rebuilding query loop`);
      this.#inputQueue.close();
      this.#abortController?.abort();
    }

    const init = this.#init;
    const qwenCfg = init.config?.providers?.qwen;
    this.#abortController = new AbortController();
    this.#inputQueue = new AsyncQueue<SDKUserMessage>();
    this.#builtSystemPromptAppend = desiredAppend;
    this.#builtAccount = desiredAccount;
    this.#builtEffort = opts.effort ?? "";
    this.#loopGeneration += 1;
    const myGeneration = this.#loopGeneration;

    const sessionOpts = this.#hasQueried
      ? { resume: this.#backingId }
      : { sessionId: this.#backingId };

    // In-process servers (memory, fleet) mount natively; the Claude SDK's
    // McpSdkServerConfigWithInstance and Qwen's SDKMcpServerConfig are the same
    // `{type:"sdk", name, instance}` shape, so the builder is reused as-is.
    const mcpServers: Record<string, unknown> = {
      ...registryServersForQwen(init.mcpRegistry),
      // OAuth registry servers through the daemon's relay (#396), re-minted
      // per query: the SDK hands this config to its CLI in-process (its
      // initialize control message), not on argv or in the agent's env.
      ...proxiedServersForQwen(this.#proxy),
      ...(init.memory
        ? {
            codeoid_memory: buildMemoryMcpServer(init.memory, {
              workspaceId: init.workspaceId,
              sessionId: init.sessionId,
            }),
          }
        : {}),
      ...(init.fleet ? { codeoid_fleet: init.fleet } : {}),
      // The sandbox's ask for a directory to write (sandbox/request-directory.ts), in-process like memory.
      ...(init.requestDirectory ? { [SANDBOX_MCP_SERVER_NAME]: buildSandboxMcpServer(init.sessionId, (_id, input) => (init.requestDirectory as (i: RequestDirectoryInput) => Promise<string>)(input), init.pullRequests?.()) } : {}),
    };

    // An account is an API key with its endpoint; it replaces the configured auth.
    const authType = account ? "openai" : resolveQwenAuthType(qwenCfg?.authType);
    const baseUrl = account ? resolveQwenBaseUrl(account.account.baseUrl) : resolveQwenBaseUrl(qwenCfg?.baseUrl);
    const model = opts.model ?? qwenCfg?.model;
    this.#currentModel = model ?? null;
    this.#currentBaseUrl = baseUrl ?? null;
    this.#currentAuthType = authType;
    this.#currentApiKey = account ? (account.account.token ?? null) : (process.env.OPENAI_API_KEY ?? null);
    this.#onAccount = account !== null;

    const qwenEnv = withExtraEnv(
      {
        ...buildQwenEnv(),
        // An account's key, and none of the daemon's (blanked: the SDK merges over process.env).
        // An account: its key and its own home, and none of the daemon's keys.
        ...(account ? qwenAccountEnv(account, buildQwenEnv()) : {}),
        ...(baseUrl ? { OPENAI_BASE_URL: baseUrl } : {}),
        ...(model ? { OPENAI_MODEL: model } : {}),
        // codeoid's settings defaults (writeQwenDefaults), unless the owner already points Qwen at their own.
        [QWEN_DEFAULTS_ENV]: process.env[QWEN_DEFAULTS_ENV] || writeQwenDefaults(join(homedir(), ".codeoid", "qwen"), qwenCfg?.maxToolCallsPerTurn),
      },
      init.extraEnv,
    );
    // The OS sandbox (#448): the SDK spawns a launcher that starts its CLI
    // inside the session's sandbox. The last query's sandbox goes with it.
    const sandboxed = qwenExecutableOption(init.sandbox?.() ?? null, qwenCfg?.command, qwenEnv);
    void this.#sandboxHandle?.close();
    this.#sandboxHandle = sandboxed.handle ?? null;
    this.#query = query({
      prompt: this.#inputQueue,
      options: {
        cwd: opts.workdir,
        abortController: this.#abortController,
        // Explicit allowlist + blanking of everything else — the SDK MERGES
        // this over process.env rather than replacing it (see buildQwenEnv).
        // The caller's extra env goes on last; withExtraEnv refuses every
        // OPENAI_/QWEN_/DASHSCOPE_ and credential-shaped key, so it can't
        // undo the blanking or the account. Sandboxed: its private home.
        env: sandboxed.env ?? qwenEnv,
        authType,
        ...(model ? { model } : {}),
        // qwen-code takes a LIST of capacity fallbacks (max 3), where the
        // Claude SDK takes a single id; codeoid tracks one, so wrap it.
        ...(opts.fallbackModel ? { fallbackModel: [opts.fallbackModel] } : {}),
        ...(sandboxed.pathToQwenExecutable ? { pathToQwenExecutable: sandboxed.pathToQwenExecutable } : {}),
        // codeoid's gate is the only approval authority. `default` keeps
        // read-only tools uncontrolled and routes every write through
        // canUseTool; qwen-code's own `auto` mode would silently auto-approve
        // edits and shell commands, bypassing the gate entirely.
        permissionMode: "default",
        // Thinking effort (#417); the SDK clamps it to what the model takes.
        ...(opts.effort ? { effort: qwenEffort(opts.effort) } : {}),
        includePartialMessages: true,
        allowedTools: [
          ...(init.memory ? MEMORY_TOOL_NAMES.map((t) => `mcp__codeoid_memory__${t}`) : []),
          ...(init.fleet ? FLEET_TOOL_NAMES.map((t) => `mcp__codeoid_fleet__${t}`) : []),
        ],
        ...(Object.keys(mcpServers).length > 0
          ? { mcpServers: mcpServers as never }
          : {}),
        // Workstream isolation (G1): Qwen also loads MCP servers from its own
        // settings (~/.qwen, a project's .qwen/ and .mcp.json): kept to the
        // names codeoid mounts. Empty would mean "no filter".
        ...(init.mcpRegistry?.isolated
          ? { allowedMcpServerNames: allowedMcpNames(Object.keys(mcpServers)) }
          : {}),
        ...(desiredAppend
          ? {
              systemPrompt: {
                type: "preset" as const,
                preset: "qwen_code" as const,
                append: desiredAppend,
              },
            }
          : {}),
        ...sessionOpts,
        stderr: (data: string) => {
          process.stderr.write(`[qwen-subprocess ${init.sessionId.slice(0, 8)}] ${data}`);
        },
        canUseTool: async (toolName, input) => {
          const inputObj = (input ?? {}) as Record<string, unknown>;
          const canUse = this.#currentCanUseTool;
          if (!canUse) return { behavior: "deny" as const, message: "provider not ready" };

          const pending = this.#matchPendingTool(toolName, inputObj);
          init.store.audit(
            this.#currentSender?.sub ?? "unknown",
            "session.tool_call",
            init.sessionId,
            `tool=${toolName}`,
          );
          const result = await canUse(pending.id, pending.approvalId, toolName, inputObj);
          if (result.behavior === "allow") {
            return {
              behavior: "allow" as const,
              updatedInput: (result.updatedInput ?? inputObj) as never,
            };
          }
          return { behavior: "deny" as const, message: result.message ?? "Denied" };
        },
      },
    });

    this.#hasQueried = true;

    // Not for a named account: its endpoint and plan aren't every session's,
    // and the catalog cache is per backend.
    if (init.onModels && !this.#onAccount) {
      // Fired on every loop build, so a model added to the gateway shows up on
      // the next session rather than waiting for a daemon restart.
      void this.#loadCatalog()
        .then((models) => {
          if (models.length > 0) {
            init.onModels?.(
              models.map((m) => ({
                value: m.id,
                displayName: m.displayName,
                ...(m.description ? { description: m.description } : {}),
                // Forwarded, not dropped: qwen is the one backend that knows
                // the window before a turn runs.
                ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
              })),
            );
          }
        })
        .catch(() => {});
    }

    const query$ = this.#query;
    const ac = this.#abortController;
    const queue$ = this.#inputQueue;
    let selfTask: Promise<void> | null = null;

    let recoverContent: string | null = null;

    selfTask = this.#consumerTask = (async () => {
      try {
        for await (const msg of query$) {
          if (this.#loopGeneration !== myGeneration) break;
          this.#translate(msg);
        }
      } catch (err) {
        if (!ac.signal.aborted && this.#loopGeneration === myGeneration) {
          const emsg = err instanceof Error ? err.message : String(err);
          if (
            this.#hasQueried &&
            !this.#backingRecoveryAttempted &&
            this.#lastPushedContent !== null &&
            isBackingSessionMissing(emsg)
          ) {
            console.error(
              `[qwen-provider ${init.sessionId.slice(0, 8)}] backing session missing — scheduling recovery`,
            );
            recoverContent = this.#lastPushedContent;
          } else {
            console.error(`[qwen-provider ${init.sessionId.slice(0, 8)}] SDK query failed: ${emsg}`);
            this.#emit({ type: "error", message: emsg });
          }
        }
      } finally {
        if (this.#loopGeneration === myGeneration) {
          this.#currentTurnQueue?.close();
          this.#currentTurnQueue = null;
        }
        if (this.#query === query$) this.#query = null;
        if (this.#abortController === ac) this.#abortController = null;
        queue$?.close();
        if (this.#inputQueue === queue$) this.#inputQueue = null;
        if (this.#consumerTask === selfTask) this.#consumerTask = null;
      }

      // Post-teardown recovery, mirroring ClaudeProvider: Session resets us to
      // a fresh backing id and replays the turn as a create. Skipped for a
      // superseded loop — the rebuild already owns session continuity.
      if (recoverContent !== null && this.#loopGeneration === myGeneration) {
        this.#backingRecoveryAttempted = true;
        this.onRecoveryNeeded?.(recoverContent);
      }
    })();
  }

  /**
   * Resolve the `tool_use` id for a `canUseTool` callback.
   *
   * Qwen's CanUseTool signature is `(toolName, input, {signal, suggestions})` —
   * no `toolUseID`, unlike the Claude SDK (which codeoid leans on for issue
   * #81). The real id therefore has to come from the assistant message's
   * `tool_use` block, which always arrives BEFORE the permission request.
   *
   * Matching is oldest-first among UNGATED entries of the same NAME, never
   * positional: read-only tools are auto-approved and never reach this
   * callback, so a positional queue would desync on the first auto-allowed
   * call — exactly the #81 failure. Name-keyed is sound because auto-approval
   * is a property of the tool's identity, so either every call of a name is
   * gated or none is.
   *
   * A miss (no announced block — e.g. a tool synthesised outside the assistant
   * turn) still yields a usable correlation pair rather than denying, and is
   * announced so the client renders it.
   */
  #matchPendingTool(toolName: string, input: Record<string, unknown>): PendingTool {
    const hit = this.#pendingTools.find((p) => p.name === toolName && !p.gated);
    if (hit) {
      hit.gated = true;
      return hit;
    }
    const synthetic: PendingTool = {
      id: randomUUID(),
      name: toolName,
      input,
      approvalId: randomUUID(),
      gated: true,
    };
    this.#pendingTools.push(synthetic);
    this.#emit({
      type: "tool_start",
      toolId: synthetic.id,
      sdkToolUseId: synthetic.id,
      name: toolName,
      input,
      approvalId: synthetic.approvalId,
    });
    return synthetic;
  }

  /** Kept across messages: a turn's usage is summed request by request (#430). */
  #translateState: QwenTranslateState | null = null;

  /** Translate one SDKMessage into ProviderEvents. */
  #translate(msg: SDKMessage): void {
    if (!this.#translateState) this.#translateState = { pendingTools: this.#pendingTools, seenSubagents: this.#seenSubagents };
    const state = this.#translateState;
    // Interrupt and a session reset swap these for fresh ones: follow them.
    state.pendingTools = this.#pendingTools;
    state.seenSubagents = this.#seenSubagents;
    state.requestedModel = this.#currentModel;
    translateQwenMessage(msg, this.#emit.bind(this), this.id, state);
  }
}

// ── Pure translation (exported for unit tests) ────────────────────────────────

export interface QwenTranslateState {
  pendingTools: PendingTool[];
  seenSubagents: Set<string>;
  /**
   * Model this loop was built with. qwen-code's `result` message frequently
   * omits `modelUsage` (observed empty against the Bailian gateway), which
   * would leave every turn attributed to "unknown" in usage accounting — so
   * the requested id is the fallback.
   */
  requestedModel?: string | null;
  /**
   * This turn's usage so far, request by request (#430). qwen-code's result
   * carries the session's cumulative totals, so a turn's own are summed here.
   */
  turnUsage?: LLMCallUsage & { calls: number };
}

/**
 * Translate one `@qwen-code/sdk` SDKMessage into zero or more ProviderEvents.
 * Pure apart from calling `emit` and mutating the caller-owned `state`, so it
 * can be unit-tested without spawning the CLI.
 */
export function translateQwenMessage(
  msg: SDKMessage,
  emit: (event: ProviderEvent) => void,
  providerId: string,
  state: QwenTranslateState,
): void {
  switch (msg.type) {
    case "assistant": {
      const m = msg as unknown as {
        message: {
          content?: unknown;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
        parent_tool_use_id: string | null;
      };
      const parentToolUseId = m.parent_tool_use_id ?? null;

      // The SDK exposes no SubagentStart hook, so a first sighting of a
      // parent_tool_use_id IS the subagent's start. agent_type isn't reported;
      // the spawning tool's name is the closest available label.
      if (parentToolUseId && !state.seenSubagents.has(parentToolUseId)) {
        state.seenSubagents.add(parentToolUseId);
        const spawner = state.pendingTools.find((p) => p.id === parentToolUseId);
        emit({
          type: "subagent_start",
          agentId: parentToolUseId,
          agentType: spawner?.name ?? "subagent",
        });
      }

      const perCall = m.message?.usage;
      // qwen-code splits a request into a message per block type, all but the
      // last with zeroed usage; a sub-agent's never has any. Neither is a
      // report: a sub-agent's request is one whose spend is never told (#430).
      const reported = !!perCall && (perCall.input_tokens ?? 0) + (perCall.output_tokens ?? 0) + (perCall.cache_read_input_tokens ?? 0) + (perCall.cache_creation_input_tokens ?? 0) > 0;
      if (parentToolUseId && !reported) emit({ type: "model_request" });
      if (perCall && reported) {
        // qwen-code's input_tokens includes the cached ones it also reports as cache reads.
        const cached = perCall.cache_read_input_tokens ?? 0;
        const usage: LLMCallUsage = {
          inputTokens: Math.max(0, (perCall.input_tokens ?? 0) - cached),
          cacheReadTokens: cached,
          cacheCreationTokens: perCall.cache_creation_input_tokens ?? 0,
          outputTokens: perCall.output_tokens ?? 0,
        };
        emit({ type: "llm_call", usage, isPrimary: parentToolUseId === null, parentToolUseId });
        // Every request costs, a sub-agent's included.
        if (!state.turnUsage) state.turnUsage = { inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, calls: 0 };
        const t = state.turnUsage;
        t.inputTokens += usage.inputTokens;
        t.cacheReadTokens += usage.cacheReadTokens;
        t.cacheCreationTokens += usage.cacheCreationTokens;
        t.outputTokens += usage.outputTokens;
        t.calls += 1;
      }

      const content = Array.isArray(m.message?.content)
        ? (m.message.content as Array<Record<string, unknown>>)
        : [];
      const textParts: string[] = [];
      for (const block of content) {
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
          continue;
        }
        // Announce tool calls here — this is the only place the real
        // tool_use id is available (see QwenProvider#matchPendingTool).
        if (block.type === "tool_use" && typeof block.id === "string") {
          if (state.pendingTools.some((p) => p.id === block.id)) continue;
          const pending: PendingTool = {
            id: block.id,
            name: typeof block.name === "string" ? block.name : "unknown",
            input: (block.input as Record<string, unknown>) ?? {},
            approvalId: randomUUID(),
            gated: false,
          };
          state.pendingTools.push(pending);
          emit({
            type: "tool_start",
            toolId: pending.id,
            sdkToolUseId: pending.id,
            ...(parentToolUseId ? { sdkAgentId: parentToolUseId } : {}),
            name: pending.name,
            input: pending.input,
            approvalId: pending.approvalId,
          });
        }
      }
      if (textParts.length > 0) {
        emit({ type: "text_done", content: textParts.join(""), parentToolUseId });
      }
      break;
    }

    case "stream_event": {
      const m = msg as unknown as {
        event?: {
          type?: string;
          index?: number;
          content_block?: { type?: string };
          delta?: { type?: string; text?: string; thinking?: string };
        };
        parent_tool_use_id?: string | null;
      };
      const event = m.event;
      if (!event) break;
      const parentToolUseId = m.parent_tool_use_id ?? null;

      if (event.type === "content_block_start" && event.content_block?.type === "thinking") {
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
          emit({
            type: "thinking_delta",
            content: event.delta.thinking,
            blockIndex: event.index,
            parentToolUseId,
          });
        }
        break;
      }
      if (event.type === "content_block_stop") {
        emit({ type: "thinking_done", blockIndex: event.index, parentToolUseId });
      }
      break;
    }

    case "user": {
      const content = (msg.message as { content?: unknown }).content;
      if (!Array.isArray(content)) break;
      for (const block of content as Array<Record<string, unknown>>) {
        if (block.type !== "tool_result") continue;
        const useId = typeof block.tool_use_id === "string" ? block.tool_use_id : null;
        if (!useId) continue;
        emit({
          type: "tool_complete",
          sdkToolUseId: useId,
          output: extractToolResultText(block.content),
          success: block.is_error !== true,
          ...toolCompleteImages(block.content),
        });
        const i = state.pendingTools.findIndex((p) => p.id === useId);
        if (i !== -1) state.pendingTools.splice(i, 1);
      }
      break;
    }

    case "system": {
      const subtype = (msg as { subtype?: string }).subtype;
      if (subtype !== "init") break;
      const m = msg as { mcp_servers?: Array<{ name: string; status: string }>; tools?: string[] };
      const servers: Record<string, string> = {};
      const tools: Record<string, string[]> = {};
      for (const s of m.mcp_servers ?? []) {
        servers[s.name] = s.status;
        tools[s.name] = [];
      }
      for (const t of m.tools ?? []) {
        if (!t.startsWith("mcp__")) continue;
        const rest = t.slice("mcp__".length);
        const sep = rest.indexOf("__");
        if (sep <= 0) continue;
        const server = rest.slice(0, sep);
        tools[server] ??= [];
        tools[server].push(t);
      }
      emit({ type: "mcp_init", servers, tools });
      break;
    }

    case "result": {
      const r = msg as unknown as {
        subtype?: string;
        is_error?: boolean;
        num_turns?: number;
        result?: string;
        duration_ms?: number;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
        modelUsage?: Record<string, unknown>;
        error?: { message?: string };
      };
      // A turn is over: nothing may stay pending into the next one, or a stale
      // entry would mis-correlate a later same-named call.
      state.pendingTools.length = 0;
      // qwen-code reports no usage for a sub-agent's requests (only the
      // session's running total has them): a turn that ran one is unknown (#430).
      const ranSubagent = state.seenSubagents.size > 0;
      state.seenSubagents.clear();
      // The turn's own usage, summed per request — never the result's, which
      // is the session's cumulative total (#430).
      const turn = state.turnUsage;
      state.turnUsage = undefined;

      const normalized: NormalizedTurnResult = {
        providerId,
        model: Object.keys(r.modelUsage ?? {})[0] ?? state.requestedModel ?? "unknown",
        inputTokens: turn?.inputTokens ?? 0,
        outputTokens: turn?.outputTokens ?? 0,
        cacheReadTokens: turn?.cacheReadTokens ?? 0,
        cacheCreationTokens: turn?.cacheCreationTokens ?? 0,
        // Qwen doesn't price responses: the session prices the tokens. A turn
        // that ran without reporting usage is unknown (a failed one spent
        // nothing); so is one that used several models, whose tokens can't be
        // priced at one model's rate, and one that ran a sub-agent.
        totalCostUsd: 0,
        // A failed result that still went to the model (num_turns) spent too.
        ...((!turn && (r.is_error !== true || (r.num_turns ?? 0) > 0)) || Object.keys(r.modelUsage ?? {}).length > 1 || ranSubagent
          ? { costSource: "unknown" as const }
          : {}),
        durationMs: r.duration_ms ?? 0,
        stopReason: r.subtype,
        isError: r.is_error,
        errorMessage:
          r.is_error === true ? (r.error?.message ?? r.result ?? "qwen turn failed") : undefined,
      };
      emit({ type: "turn_done", result: normalized });
      break;
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guarantee the backing id the SDK receives is a UUID.
 *
 * `query()` validates `sessionId`/`resume` and THROWS SYNCHRONOUSLY on a
 * non-UUID ("Invalid sessionId … Must be a valid UUID"). That throw would
 * escape `runTurn()` rather than arriving as a turn error, wedging the
 * session. Live codeoid ids are `randomUUID()`, so this only fires for a
 * backing id persisted by another backend, a hand-built id, or a test — where
 * degrading to a fresh backing session beats a hard failure.
 *
 * Pure + exported for unit testing.
 */
export function coerceBackingId(candidate: string, sessionId: string): string {
  if (UUID_RE.test(candidate)) return candidate;
  const replacement = randomUUID();
  console.warn(
    `[qwen-provider ${sessionId.slice(0, 8)}] backing id ${JSON.stringify(candidate)} is not a UUID — qwen-code requires one; starting a fresh backing session instead`,
  );
  return replacement;
}

/**
 * Pick the credential path. An explicit config value always wins; otherwise a
 * qwen.ai login on disk beats the API key, matching the subscription-first
 * posture codeoid uses for claude/codex.
 */
export function resolveQwenAuthType(
  configured: "openai" | "qwen-oauth" | undefined,
  oauthCredsPath: string = QWEN_OAUTH_CREDS,
): "openai" | "qwen-oauth" {
  if (configured) return configured;
  return existsSync(oauthCredsPath) ? "qwen-oauth" : "openai";
}

/**
 * Normalize `Query.getAvailableModels()`, which is typed only as
 * `Record<string, unknown> | null`.
 *
 * The shape actually emitted by @qwen-code/sdk 0.1.8 is
 * `{ subtype, models: [{ id, label, capabilities, contextWindowSize }] }` —
 * note `label`, not `name`, and no `description` (the CLI's
 * `handleGetAvailableModels` projects the registry entry down to those four
 * fields, dropping the description the registry itself carries). `name` /
 * `modelId` / `availableModels` are kept as accepted aliases so a future
 * rename doesn't silently empty the picker.
 *
 * A bare array is accepted too; anything else yields `[]` rather than throwing.
 */
export function normalizeModelCatalog(raw: unknown): ModelInfo[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { availableModels?: unknown })?.availableModels)
      ? ((raw as { availableModels: unknown[] }).availableModels)
      : Array.isArray((raw as { models?: unknown })?.models)
        ? ((raw as { models: unknown[] }).models)
        : [];
  const out: ModelInfo[] = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      out.push({ id: entry, displayName: entry });
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const id = typeof e.modelId === "string" ? e.modelId : typeof e.id === "string" ? e.id : null;
    if (!id) continue;
    const label =
      typeof e.label === "string" ? e.label : typeof e.name === "string" ? e.name : id;
    // `contextWindowSize` is the one backend in codeoid that publishes a
    // window on its CATALOG rather than on a turn result — so it is known
    // before the first turn, which is exactly when the daemon would otherwise
    // have to infer one from the model id. Dropping it (as this projection
    // used to) threw away the best signal any provider gives us.
    const window =
      typeof e.contextWindowSize === "number"
        ? e.contextWindowSize
        : typeof e.contextWindow === "number"
          ? e.contextWindow
          : undefined;
    out.push({
      id,
      displayName: label,
      ...(typeof e.description === "string" ? { description: e.description } : {}),
      ...(window !== undefined && window > 0 ? { contextWindow: window } : {}),
    });
  }
  return out;
}

/**
 * Does this SDK error look like "the backing session I asked to resume does
 * not exist"?
 *
 * ClaudeProvider can match a precise string ("No conversation found with
 * session ID"). qwen-code gives us nothing that specific: asked to `resume` a
 * chat id it has no file for, the CLI exits during initialization and the SDK
 * surfaces the generic `CLI process exited with code 1`. Reproduced against
 * @qwen-code/sdk 0.1.8 — flipping only `sessionId:` to `resume:` for an
 * unknown id turns a clean `result success` into exactly that error.
 *
 * So the match is necessarily broader than Claude's and will also catch a CLI
 * that died at startup for an unrelated reason (a rejected key, say). That is
 * acceptable because of how the call site is guarded: recovery only runs when
 * we were RESUMING (`hasQueried`), only once per backing session
 * (`backingRecoveryAttempted`), and it re-runs the same turn as a create. A
 * misfire therefore costs one retry, after which the real error surfaces
 * normally instead of being swallowed.
 *
 * Exported for unit testing.
 */
export function isBackingSessionMissing(message: string): boolean {
  return (
    /CLI process exited with code 1/i.test(message) ||
    /No conversation found with session ID/i.test(message)
  );
}

/** Give up on a catalog fetch well inside any reasonable session-start budget. */
const CATALOG_FETCH_TIMEOUT_MS = 10_000;

/**
 * Fetch an OpenAI-compatible `GET /models` catalog.
 *
 * Every gateway codeoid points the qwen backend at (DashScope, the Bailian
 * token-plan host, or a bring-your-own URL) speaks the OpenAI wire protocol —
 * that is the whole premise of `authType: "openai"` — so `/models` is
 * available and authoritative. Response shape is
 * `{ object: "list", data: [{ id, object, created, owned_by }] }`; only `id`
 * is load-bearing here.
 *
 * Exported for unit testing. Throws on transport error or non-2xx.
 */
export async function fetchOpenAiModelCatalog(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelInfo[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
  const body: unknown = await res.json();
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: ModelInfo[] = [];
  for (const entry of data) {
    const id =
      typeof entry === "string"
        ? entry
        : typeof (entry as { id?: unknown })?.id === "string"
          ? ((entry as { id: string }).id)
          : null;
    if (id) out.push({ id, displayName: id });
  }
  return out;
}

/**
 * Union two catalogs, deduped by model id, `primary` order first.
 *
 * Where both sources carry the same id, the richer entry wins: an entry whose
 * `displayName` differs from its id has a real human label behind it (the
 * qwen-code registry supplies these; `/models` returns bare ids), so that one
 * is kept and its description carried over.
 *
 * Exported for unit testing.
 */
export function unionCatalogs(
  primary: readonly ModelInfo[],
  secondary: readonly ModelInfo[],
): ModelInfo[] {
  const labelled = (m: ModelInfo): boolean => m.displayName !== m.id;
  const byId = new Map<string, ModelInfo>();
  for (const m of [...primary, ...secondary]) {
    const existing = byId.get(m.id);
    if (!existing) {
      byId.set(m.id, m);
      continue;
    }
    const winner = !labelled(existing) && labelled(m) ? m : existing;
    // The label decides which entry wins; the window is a separate fact and
    // must survive whichever one does. The gateway's `/models` carries no
    // windows, so on a collision the bare live entry used to win and silently
    // drop the window qwen-code's registry had for the same id.
    const window = existing.contextWindow ?? m.contextWindow;
    byId.set(m.id, window !== undefined ? { ...winner, contextWindow: window } : winner);
  }
  return [...byId.values()];
}

/** The registry's OAuth servers as qwen MCP configs, through the relay (#396). */
export function proxiedServersForQwen(lease: McpProxyLease): Record<string, unknown> {
  const proxied = lease.renew();
  if (!proxied) return {};
  return Object.fromEntries(
    proxied.servers.map((s) => [s.name, { httpUrl: s.url, headers: { Authorization: `Bearer ${proxied.token}` } }]),
  );
}

/**
 * Registry servers for the qwen backend, as SDK MCP configs — a native mount,
 * since qwen-code owns its own MCP client. `${VAR}` env refs and
 * `bearerTokenEnv` resolve against the daemon env here so secrets never live
 * in config; tool calls still gate through canUseTool.
 */
export function registryServersForQwen(
  registry: McpServerView | undefined,
): Record<string, unknown> {
  if (!registry) return {};
  const out: Record<string, unknown> = {};
  for (const spec of registry.forNativeMount("qwen")) {
    const t = spec.transport;
    if (t.kind === "stdio") {
      out[spec.name] = {
        command: t.command,
        args: t.args,
        env: resolveEnvMap(t.env ?? {}, process.env),
      };
    } else if (t.kind === "http") {
      const headers: Record<string, string> = { ...t.headers };
      if (t.bearerTokenEnv) {
        const tok = process.env[t.bearerTokenEnv];
        if (tok) headers.Authorization = `Bearer ${tok}`;
      }
      out[spec.name] = { httpUrl: t.url, headers };
    }
  }
  return out;
}

export function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type === "image") {
      parts.push("[image]");
    } else if (typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/** codeoid's effort scale on qwen-code's (#417): it has no Off or Minimal — both are its lowest, Low. */
export function qwenEffort(effort: EffortLevel): "low" | "medium" | "high" | "xhigh" | "max" {
  return effort === "off" || effort === "minimal" ? "low" : effort;
}

/**
 * The argv the Qwen SDK would spawn its CLI with (its `pathToQwenExecutable`
 * rules): the bundled CLI run by this runtime when none is configured, a
 * script run by it, a name looked up on PATH, a native binary as is.
 */
export function qwenCliArgv(configured: string | undefined): string[] {
  if (!configured) {
    const pkg = createRequire(import.meta.url).resolve("@qwen-code/sdk/package.json");
    return [process.execPath, join(dirname(pkg), "dist", "cli", "cli.js")];
  }
  if (!configured.includes("/")) return [Bun.which(configured) ?? configured];
  const abs = resolvePath(configured);
  return /\.(?:m?js|cjs)$/i.test(abs) ? [process.execPath, abs] : [abs];
}

/** Qwen Code's lowest-precedence settings file: a user's or project's own settings override it. */
export const QWEN_DEFAULTS_ENV = "QWEN_CODE_SYSTEM_DEFAULTS_PATH";
const QWEN_DEFAULTS_FILE = "codeoid-qwen-defaults.json";

/**
 * Settings codeoid gives every Qwen session as system defaults. Today one:
 * no per-turn tool-call cap (Qwen's default of 100 halts long agentic turns;
 * codeoid's tool budgets and time limits bound the session instead), unless
 * `providers.qwen.maxToolCallsPerTurn` says otherwise. Written once per
 * session start; returns the file's path.
 */
export function writeQwenDefaults(dir: string, maxToolCallsPerTurn: number | undefined): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, QWEN_DEFAULTS_FILE);
  writeFileSync(file, `${JSON.stringify({ model: { maxToolCallsPerTurn: maxToolCallsPerTurn ?? 0 } }, null, 2)}\n`);
  return file;
}

/**
 * The SDK's `pathToQwenExecutable` (#448): with the session's sandbox
 * around the process, a launcher that starts the CLI inside it, in a private
 * copy of its home (backend-home.ts: its login a private copy written back
 * when the handle closes, its sessions the session's own; `env` gets `QWEN_HOME`), and the handle it runs in (the caller
 * closes it when the query is replaced); else the configured command, or
 * none (the bundled CLI). One launcher per session, rewritten in place.
 */
export function qwenExecutableOption<E extends Record<string, string | undefined>>(
  rt: SandboxRuntime | null,
  configured: string | undefined,
  env: E,
): { pathToQwenExecutable?: string; env?: E & { QWEN_HOME: string }; handle?: SandboxHandle } {
  if (!rt?.plan.wrapsBackend) return configured ? { pathToQwenExecutable: configured } : {};
  const argv = qwenCliArgv(configured);
  const own = preparePrivateHome(env.QWEN_HOME || join(env.HOME || homedir(), ".qwen"), rt.privateHome("qwen"), QWEN_HOME_LAYOUT, { state: rt.stateDir("qwen") });
  const withHome: E & { QWEN_HOME: string } = { ...env, QWEN_HOME: own.home };
  // The settings defaults file lives in the daemon's home, which the sandbox hides: the CLI gets a copy in its private home.
  const defaults = env[QWEN_DEFAULTS_ENV];
  if (defaults && existsSync(defaults)) {
    const copy = join(own.home, QWEN_DEFAULTS_FILE);
    writeFileSync(copy, readFileSync(defaults));
    (withHome as Record<string, string | undefined>)[QWEN_DEFAULTS_ENV] = copy;
  }
  // Closed when the query is replaced or torn down: a login the CLI refreshed is written back then.
  const handle = withLoginsSynced(rt.openSync(own.writable, { readable: [...own.readable, ...programLocations(argv[0] ?? "", argv.slice(1))] }), own, rt.warn);
  return { pathToQwenExecutable: rt.launcher(handle, argv, Object.keys(withHome), "qwen"), env: withHome, handle };
}
