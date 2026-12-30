/**
 * GeminiAcpProvider — Google's gemini-cli as a codeoid backend, driven over
 * ACP (Agent Client Protocol: newline JSON-RPC over stdio, the standardized
 * editor↔agent protocol; gemini-cli exposes it via the stable `--acp` flag).
 *
 * Auth is the user's Google account OAuth living in ~/.gemini (free tier /
 * AI Pro / Code Assist) — subscription posture like claude/codex; codeoid
 * never touches tokens. See docs/provider-gemini-acp-design.md.
 *
 * ACP mapping:
 *   session/new {cwd}                  → backing session (sessionId)
 *   session/prompt → result.stopReason → turn boundary (turn_done)
 *   session/update notifications       → agent_message_chunk → text_delta,
 *     agent_thought_chunk → thinking_delta, tool_call/tool_call_update →
 *     tool_start/tool_complete
 *   session/request_permission (server→client request) → canUseTool; deny
 *     picks a reject option — fail-closed: no gate/no reject option → cancel
 *   session/cancel                     → interrupt
 *   fs/* + terminal/* client caps are DECLINED at initialize — gemini-cli
 *   uses its own tools, all gated by session/request_permission; if such a
 *   request still arrives, it is refused (fail closed).
 *
 * The provider is deliberately thin over the protocol: any ACP-speaking
 * agent becomes a backend through {@link AcpProvider} and an
 * {@link AcpAgentSpec} — how its process starts (binary, home, sandbox) and,
 * when it offers models over ACP, how one is picked. The Gemini CLI is one
 * spec ({@link GeminiAcpProvider}); the Antigravity CLI is another
 * (providers/antigravity).
 */

import { toolCompleteImages } from "../../tool-images.js";
import { SANDBOX_MCP_SERVER_NAME, type SandboxMcpMount } from "../../sandbox/request-directory.js";
import type { McpTenant } from "../../mcp/oauth.js";
import { AsyncQueue } from "../../async-queue.js";
import type { Store } from "../../store.js";
import type {
  ModelInfo,
  NormalizedTurnResult,
  ProviderEvent,
  SessionProvider,
  ToolApprovalFn,
  TurnOpts,
  TurnRun,
  CatalogEntry,
} from "../interface.js";
import { renderHistorySeed, type CanonicalTurn, type HistorySeedResult } from "../canonical.js";
import { buildGeminiCliEnv, withExtraEnv } from "../env.js";
import { StdioJsonRpcProcess } from "../jsonrpc-stdio.js";
import { MEMORY_MCP_SERVER_NAME, type MemoryMcpMount } from "../../memory/mcp-http.js";
import { BLACKBOARD_MCP_SERVER_NAME } from "../../blackboard/mcp-http.js";
import type { McpServerView } from "../../mcp/registry.js";
import { McpProxyLease, type McpProxyMount } from "../../mcp/proxy.js";
import { resolveEnvMap } from "../../mcp/types.js";
import type { ResolvedAccount } from "../../accounts.js";
import { applyGeminiCliAccount, applyGeminiCliEffort, defaultGeminiCliRoot } from "../../account-apply.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { GEMINI_CLI_HOME_LAYOUT, preparePrivateHome, withLoginsSynced } from "../../sandbox/backend-home.js";
import { programLocations } from "../../sandbox/policy.js";
import type { SandboxRuntime } from "../../sandbox/session-sandbox.js";
import type { SandboxHandle } from "../../sandbox/types.js";
import { effortRejectionHint } from "../effort.js";
import type { EffortLevel } from "../../../protocol/types.js";

export interface GeminiAcpProviderInit {
  /** The session's OS sandbox while on (ProviderSessionInit.sandbox, #448): the CLI starts inside it. */
  sandbox?: () => SandboxRuntime | null;
  sessionId: string;
  /** ACP sessionId from a previous run, or the codeoid session id on first run. */
  initialBackingId: string;
  command: string;
  argsPrefix?: string[];
  store: Store;
  /** Tenant-scoped memory workspace id — the scope a mounted memory token binds to. */
  workspaceId?: string;
  /** The session's tenant — whose credentials an OAuth MCP server uses. */
  tenant?: McpTenant;
  /**
   * Shared in-daemon memory MCP endpoint + URL. When present (memory enabled),
   * the provider mounts it on session/new so gemini-cli can page the verbatim
   * store on demand — the precondition for the Verbatim Working Set strategy.
   */
  memoryMcp?: MemoryMcpMount;
  /** The daemon's OAuth MCP relay (#396): how this backend reaches the
   *  registry's OAuth servers without holding their tokens. */
  mcpProxy?: McpProxyMount;
  /**
   * Role-scoped goal-blackboard mount, resolved LAZILY.
   *
   * A getter rather than a value because the orchestrator's own mount is
   * scoped to a goal id that IS its session id — so it cannot exist until
   * after the Session is constructed. Providers read it when they build their
   * server list (per turn for claude), by which time it is set.
   */
  blackboardMcp?: () => { url: string; token: string } | undefined;
  /** The sandbox's `request_directory` over the daemon's `/mcp/sandbox` (sandbox/request-directory.ts). */
  sandboxMcp?: () => SandboxMcpMount | undefined;

  /** Cross-backend MCP registry — external servers mount on session/new
   *  (gemini-cli owns its client); approval flows through canUseTool. */
  mcpRegistry?: McpServerView;
  /**
   * This session's account for the backend, resolved when the process is
   * spawned (accounts.ts); null = the daemon's own login. Throws when the
   * chosen account can't be used — the turn fails, never another credential.
   */
  resolveAccount?: () => ResolvedAccount | null;
  onModels?: (models: ReadonlyArray<CatalogEntry>) => void;
  /** Caller env for the child process (ProviderSessionInit.extraEnv), merged last via withExtraEnv. */
  extraEnv?: Readonly<Record<string, string>>;
}

/** The models an agent offers on session/new (ACP's `models`). */
export interface AcpSessionModels {
  availableModels: Array<{ modelId: string; name?: string; description?: string }>;
  currentModelId?: string;
}

/** What an agent spec's launch is given, each time the agent's process starts. */
export interface AcpLaunchContext {
  opts: TurnOpts;
  /** The session's account for the backend, resolved now; null = the daemon's own login. */
  account: ResolvedAccount | null;
  /** The session's OS sandbox, when on (#448). */
  sandbox: SandboxRuntime | null;
  /** Caller env for the child process, merged last via withExtraEnv. */
  extraEnv: Readonly<Record<string, string>> | undefined;
  /** The MCP servers codeoid mounts, by name, under workstream isolation (G1); null = not isolated. */
  isolatedMcpNames: string[] | null;
}

/** How an agent's process starts. */
export interface AcpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The sandbox it starts in, closed when it exits. */
  handle: SandboxHandle | null;
}

/** One ACP agent as a codeoid backend: what differs between them. */
export interface AcpAgentSpec {
  id: string;
  displayName: string;
  /** Short name for messages ("gemini-cli", "antigravity"). */
  name: string;
  /** How a thinking-effort change reaches it (SessionProvider.effortChange). */
  effortChange?: "turn" | "restart";
  /** Start inputs: binary, args, env, sandbox. Throws when it can't start (the turn fails). */
  launch(ctx: AcpLaunchContext): Promise<AcpLaunch>;
  /**
   * For an agent that offers models over ACP: the model this turn should run
   * (sent as `session/set_model` when it isn't the current one), or null to
   * leave the agent's choice. Throws for a model it doesn't offer.
   */
  chooseModel?(requested: string | undefined, effort: EffortLevel | undefined, models: AcpSessionModels): string | null;
  /** Its offered models as the session's catalog. */
  catalog?(models: AcpSessionModels): CatalogEntry[];
  /**
   * Its prompt results carry `usage` in the Antigravity CLI's shape
   * ({@link acpUsage}). Off for the rest: ACP's result has no usage of its
   * own, and another agent's (a later Gemini CLI's) may count differently.
   */
  reportsUsage?: boolean;
  /**
   * When session/new is refused, pick one of the agent's auth methods
   * (`authenticate`) and retry — default true. False for an agent whose
   * `authenticate` starts an interactive sign-in (it would wait on a browser
   * nobody opens): its refusal fails the turn.
   */
  authenticate?: boolean;
  /**
   * Request compact MCP memory tool declarations (`tools/list` strips per-property
   * prose and uses short descriptions) so all 4 memory tools stay within the
   * agent's model-facing declaration budget under large MCP catalogs.
   */
  compactMemoryDeclarations?: boolean;
}

export class AcpProvider implements SessionProvider {
  /**
   * An ACP permission reply only selects an option — the agent runs the
   * input it proposed, so a rewrite can't apply (#367).
   */
  readonly appliesToolInputRewrite = false;
  readonly id: string;
  readonly displayName: string;
  readonly effortChange: "turn" | "restart" | undefined;
  readonly #spec: AcpAgentSpec;
  readonly #onModels: ((models: ReadonlyArray<CatalogEntry>) => void) | null;
  /** What the agent offered on its last session/new, when it offers models. */
  #models: AcpSessionModels | null = null;
  /** The model the live ACP session runs (after any session/set_model). */
  #currentModel: string | null = null;
  /** The running turn: interrupted before its prompt was sent (during start-up or a model switch)? */
  #turn: { cancelled: boolean } | null = null;
  /** A start in flight (#ensureSession): a second turn waits on it. */
  #starting: Promise<void> | null = null;

  onRecoveryNeeded: ((content: string) => void) | undefined;

  #sessionId: string;
  #backingSessionId: string;
  #resolveAccount: (() => ResolvedAccount | null) | null;
  readonly #extraEnv: Readonly<Record<string, string>> | undefined;
  /** The session's OS sandbox, read each time the CLI starts (#448). */
  readonly #sandbox: (() => SandboxRuntime | null) | null;
  #workspaceId: string;
  #memoryMcp: MemoryMcpMount | null;
  /** Role-scoped blackboard mount; token minted+revoked by the SessionManager. */
  readonly #blackboardMcp: (() => { url: string; token: string } | undefined) | null;
  readonly #sandboxMcp: (() => SandboxMcpMount | undefined) | null;
  #mcpRegistry: McpServerView | null;
  /** Live scoped token for the mounted memory endpoint; revoked on teardown. */
  #memoryToken: string | null = null;

  #proc: StdioJsonRpcProcess | null = null;
  #acpSessionId: string | null = null;
  /** Auth methods advertised at initialize (e.g. "oauth-personal"). */
  #authMethods: string[] = [];
  #authenticated = false;
  #hasQueried = false;
  #pendingHistorySeed: string | null = null;
  /** ACP/gemini-cli has no system-prompt channel (session/new takes only cwd +
   *  MCP servers), so systemPromptAppend — the pack constitution + capability-
   *  role contract + memory guidance — is delivered as a prompt preamble. Track
   *  the last one delivered so a stable session sends it once, but a pipeline
   *  phase's role swap (a changed append) re-delivers it. */
  #lastSystemPromptAppend: string | null = null;

  // Per-turn wiring.
  #turnQueue: AsyncQueue<ProviderEvent> | null = null;
  #canUseTool: ToolApprovalFn | null = null;
  #turnStartedAt = 0;
  #turnModel: string;
  /** toolCallId → true once announced via tool_start. */
  #announcedTools = new Set<string>();

  constructor(init: GeminiAcpProviderInit, spec: AcpAgentSpec) {
    this.#spec = spec;
    this.id = spec.id;
    this.displayName = spec.displayName;
    this.effortChange = spec.effortChange;
    this.#turnModel = spec.name;
    this.#onModels = init.onModels ?? null;
    this.#sessionId = init.sessionId;
    this.#backingSessionId = init.initialBackingId;
    this.#resolveAccount = init.resolveAccount ?? null;
    this.#extraEnv = init.extraEnv;
    this.#sandbox = init.sandbox ?? null;
    this.#workspaceId = init.workspaceId ?? init.sessionId;
    this.#memoryMcp = init.memoryMcp ?? null;
    this.#blackboardMcp = init.blackboardMcp ?? null;
    this.#sandboxMcp = init.sandboxMcp ?? null;
    this.#mcpRegistry = init.mcpRegistry ?? null;
    this.#proxy = new McpProxyLease(
      init.mcpProxy,
      init.tenant ? { tenant: init.tenant, sessionId: init.sessionId, backendId: this.id, ...(init.mcpRegistry ? { view: init.mcpRegistry } : {}) } : null,
    );
  }

  /** This backend's proxy token for the registry's OAuth servers. */
  readonly #proxy: McpProxyLease;

  /**
   * True when the shared memory endpoint is mounted for this session, so
   * gemini-cli can page the verbatim store on demand. The Verbatim Working Set
   * strategy seeds a compact session map only when this holds; otherwise the
   * session falls back to the transcript seed.
   */
  get supportsMemoryTools(): boolean {
    return this.#memoryMcp != null;
  }

  get backingSessionId(): string {
    return this.#backingSessionId;
  }
  get hasQueried(): boolean {
    return this.#hasQueried;
  }
  get queuedMessages(): number {
    return 0;
  }

  resetToNewSession(newBackingId: string): void {
    // A fresh backing session starts from nothing: a seed queued for the
    // previous one (a backend switch, a rewind) must not ride along (#355).
    this.#pendingHistorySeed = null;
    this.#backingSessionId = newBackingId;
    this.#acpSessionId = null;
    this.#hasQueried = false;
  }

  setHasQueried(value: boolean): void {
    this.#hasQueried = value;
  }

  seedFromHistory(history: readonly CanonicalTurn[], opts?: { maxChars?: number }): HistorySeedResult {
    const seed = renderHistorySeed(history, { maxChars: opts?.maxChars });
    this.#pendingHistorySeed = seed.text.length > 0 ? seed.text : null;
    return seed;
  }

  /**
   * VWS transport: prepend a strategy-built block (the compact session map) to
   * the next prompt — the same channel seedFromHistory uses. The session decides
   * transcript vs session map; the provider just stashes the block.
   */
  seedText(block: string): void {
    this.#pendingHistorySeed = block.length > 0 ? block : null;
  }

  runTurn(opts: TurnOpts): TurnRun {
    const queue = new AsyncQueue<ProviderEvent>();
    this.#turnQueue = queue;
    this.#canUseTool = opts.canUseTool;
    this.#turnStartedAt = Date.now();
    this.#turnModel = opts.model ?? this.#currentModel ?? this.#spec.name;
    this.#announcedTools.clear();
    this.#hasQueried = true;
    const turn = { cancelled: false };
    this.#turn = turn;

    void this.#runPrompt(opts, turn, queue).catch((err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      // Its own queue: a later turn's must never get this one's error.
      if (!queue.closed) {
        try {
          queue.push({ type: "error", message: `${this.#spec.name}: ${text}${opts.effort ? effortRejectionHint(text, opts.effort) : ""}` });
        } catch {
          /* closed meanwhile */
        }
      }
      queue.close();
    });

    return {
      events: queue,
      interrupt: async () => {
        // A prompt not sent yet (the agent starting, a model switch) is
        // never sent: #runPrompt checks this before it.
        turn.cancelled = true;
        if (this.#proc?.alive && this.#acpSessionId) {
          // session/cancel is a NOTIFICATION; the in-flight session/prompt
          // then resolves with stopReason "cancelled" and closes the turn.
          this.#proc.notify("session/cancel", { sessionId: this.#acpSessionId });
          return;
        }
        queue.close();
      },
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    // ACP has no model-list method: an agent that offers models does so on
    // session/new (known once a session started); the Gemini CLI offers none
    // and picks from its own config/subscription tier.
    if (!this.#models || !this.#spec.catalog) return [];
    return this.#spec.catalog(this.#models).map((m) => ({
      id: m.value,
      displayName: m.displayName,
      ...(m.description ? { description: m.description } : {}),
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.efforts ? { efforts: m.efforts } : {}),
      ...(m.isDefault ? { isDefault: true } : {}),
    }));
  }

  async dispose(): Promise<void> {
    await this.teardown();
  }

  async backendProcessIds(): Promise<number[]> {
    const pid = this.#proc?.pid;
    return pid ? [pid] : [];
  }

  async teardown(): Promise<void> {
    this.#turnQueue?.close();
    this.#turnQueue = null;
    this.#proc?.kill();
    this.#proc = null;
    this.#acpSessionId = null;
    this.#currentModel = null;
    this.#revokeTokens();
  }

  #revokeTokens(): void {
    if (this.#memoryToken) {
      this.#memoryMcp?.endpoint.revoke(this.#memoryToken);
      this.#memoryToken = null;
    }
    this.#proxy.revoke();
  }

  // ── Internal ──────────────────────────────────────────────────────────

  async #runPrompt(opts: TurnOpts, turn: { cancelled: boolean }, queue: AsyncQueue<ProviderEvent>): Promise<void> {
    await this.#ensureSession(opts);
    // Interrupted, or another turn started meanwhile: this one's prompt never goes out.
    if (turn.cancelled || this.#turn !== turn || this.#turnQueue !== queue) {
      queue.close();
      return;
    }
    await this.#applyModel(opts);
    if (turn.cancelled || this.#turn !== turn) {
      // Interrupted before the prompt went out: the session/cancel it sent
      // had nothing to cancel, so end the turn here, as a cancelled one.
      if (!queue.closed && this.#turn === turn) {
        queue.push({
          type: "turn_done",
          result: {
            providerId: this.id,
            model: this.#turnModel,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalCostUsd: 0,
            costSource: "unknown",
            durationMs: Date.now() - this.#turnStartedAt,
            stopReason: "cancelled",
          },
        });
      }
      queue.close();
      return;
    }
    const seed = this.#pendingHistorySeed;
    this.#pendingHistorySeed = null;
    // Deliver systemPromptAppend as a preamble (no native channel). Send it when
    // it first appears or changes (a pipeline role swap), so a read-only reviewer
    // phase's contract + constitution actually reach gemini-cli.
    const append = opts.systemPromptAppend ?? "";
    const deliverAppend = append.length > 0 && append !== this.#lastSystemPromptAppend;
    if (append.length > 0) this.#lastSystemPromptAppend = append;
    const text = [deliverAppend ? append : "", seed ?? "", opts.userMessage]
      .filter((p) => p.length > 0)
      .join("\n\n");

    const acpSessionId = this.#acpSessionId;
    const processId = this.#proc!.pid;
    const model = this.#turnModel;
    const promptStartedAt = Date.now();
    // session/prompt resolves when the TURN ends — it IS the turn boundary.
    const result = (await this.#proc!.request(
      "session/prompt",
      {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text }],
      },
      // Turns run for minutes; Session's stall watchdog owns liveness.
      24 * 60 * 60 * 1000,
    )) as { stopReason?: string; usage?: unknown };

    // ACP's prompt result has no usage of its own; some agents add it (the
    // Antigravity CLI: input/output/cached-read/thought tokens). Without it,
    // honest zeros (StatusBar shows n/a).
    const usage = this.#spec.reportsUsage ? acpUsage(result.usage) : null;
    if (this.id === "antigravity") {
      // Correlate with agy's own logs without recording prompts or raw RPC payloads.
      console.info(`[antigravity] ACP prompt completed ${JSON.stringify({
        sessionId: this.#sessionId,
        acpSessionId,
        processId,
        model,
        stopReason: typeof result.stopReason === "string" ? result.stopReason.slice(0, 80) : null,
        durationMs: Date.now() - promptStartedAt,
        cancelled: turn.cancelled,
        usage,
      })}`);
    }
    const turnResult: NormalizedTurnResult = {
      providerId: this.id,
      model: this.#turnModel,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cacheReadTokens ?? 0,
      cacheCreationTokens: usage?.cacheCreationTokens ?? 0,
      totalCostUsd: 0,
      // A subscription's turns have no per-token price codeoid knows; with no
      // tokens at all there is nothing to price either (#430).
      costSource: "unknown",
      durationMs: Date.now() - this.#turnStartedAt,
      stopReason: result.stopReason,
    };
    this.#push({ type: "turn_done", result: turnResult });
    this.#turnQueue?.close();
  }

  /**
   * A live process and ACP session for a turn: one start at a time (a second
   * turn waits on the first's rather than spawning another), and a start
   * that fails leaves no half-started process for the next turn to reuse.
   */
  async #ensureSession(opts: TurnOpts): Promise<void> {
    if (this.#proc?.alive && this.#acpSessionId) return;
    if (this.#starting) {
      await this.#starting.catch(() => {});
      if (this.#proc?.alive && this.#acpSessionId) return;
    }
    const start = this.#startSession(opts).catch((err: unknown) => {
      if (!this.#acpSessionId) {
        this.#proc?.kill();
        this.#proc = null;
        this.#revokeTokens();
      }
      throw err;
    });
    this.#starting = start;
    try {
      await start;
    } finally {
      if (this.#starting === start) this.#starting = null;
    }
  }

  async #startSession(opts: TurnOpts): Promise<void> {
    if (!this.#proc?.alive) {
      this.#acpSessionId = null;
      this.#currentModel = null;
      const launch = await this.#spec.launch({
        opts,
        account: this.#resolveAccount?.() ?? null,
        sandbox: this.#sandbox?.() ?? null,
        extraEnv: this.#extraEnv,
        isolatedMcpNames: this.#isolatedMcpNames(),
      });
      const handle = launch.handle;
      const opened = handle;
      const name = this.#spec.name;
      let started: StdioJsonRpcProcess | null = null;
      this.#proc = started = new StdioJsonRpcProcess({
        name,
        command: launch.command,
        args: launch.args,
        cwd: opts.workdir,
        env: launch.env,
        ...(handle?.wrap ? { wrap: handle.wrap.bind(handle) } : {}),
        onNotification: (method, params) => this.#onNotification(method, params),
        onServerRequest: (method, params) => this.#onServerRequest(method, params),
        onExit: ({ code, signal, stderrTail }) => {
          // Its sandbox goes with it (#448).
          void opened?.close();
          // A process torn down (and maybe replaced) before it died says
          // nothing about the turn running now.
          if (this.#proc !== started) return;
          this.#acpSessionId = null;
          this.#currentModel = null;
          this.#revokeTokens();
          const queue = this.#turnQueue;
          if (queue && !queue.closed) {
            this.#push({
              type: "error",
              message: `${name} exited unexpectedly (code=${code} signal=${signal})${stderrTail ? `: ${stderrTail.slice(-500)}` : ""}`,
            });
            queue.close();
          }
        },
      });
      const init = (await this.#proc.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          // Declined on purpose: gemini-cli falls back to its own tools,
          // which all route through session/request_permission.
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      })) as { authMethods?: Array<{ id?: string } | string> };
      this.#authMethods = (init.authMethods ?? [])
        .map((m) => (typeof m === "string" ? m : (m.id ?? "")))
        .filter((m) => m.length > 0);
      this.#authenticated = false;
    }

    // ACP session/load (resume) is capability-gated and gemini-cli support
    // varies; first slice always starts fresh — the canonical-history seed
    // carries context across daemon restarts and switches.
    const started = await this.#sessionNew(opts.workdir);
    if (!started.sessionId) throw new Error(`${this.#spec.name} session/new returned no sessionId`);
    this.#acpSessionId = started.sessionId;
    this.#backingSessionId = started.sessionId;
    // Only an agent whose spec reads models takes them: one that doesn't
    // (the Gemini CLI) keeps reporting its turns as it always has.
    this.#models = this.#spec.catalog || this.#spec.chooseModel ? acpModels(started.models) : null;
    this.#currentModel = this.#models?.currentModelId ?? null;
    if (this.#models && this.#spec.catalog) this.#onModels?.(this.#spec.catalog(this.#models));
  }

  /**
   * Switch the live session to the model this turn asks for (`session/set_model`),
   * when the agent offers models and it isn't the one running. A model the
   * agent doesn't offer fails the turn (chooseModel throws) — never a silent
   * run on another.
   */
  async #applyModel(opts: TurnOpts): Promise<void> {
    if (!this.#spec.chooseModel || !this.#acpSessionId) return;
    if (!this.#models) {
      if (opts.model) throw new Error(`${this.#spec.name} offered no models, so "${opts.model}" can't be chosen`);
      return;
    }
    // From the model running now (a session/set_model since session/new), not the one it started on.
    const models = { ...this.#models, ...(this.#currentModel ? { currentModelId: this.#currentModel } : {}) };
    const want = this.#spec.chooseModel(opts.model ?? undefined, opts.effort ?? undefined, models);
    if (!want || want === this.#currentModel) {
      if (this.#currentModel) this.#turnModel = this.#currentModel;
      return;
    }
    await this.#proc!.request("session/set_model", { sessionId: this.#acpSessionId, modelId: want });
    this.#currentModel = want;
    this.#turnModel = want;
  }

  /**
   * session/new with an authenticate fallback. API-key setups create
   * sessions directly, but an agent whose cached credential has no
   * recorded SELECTION (observed: gemini-cli with ~/.gemini/oauth_creds
   * but no settings.json) rejects session/new until the ACP `authenticate`
   * method picks one. Prefer the OAuth method — the subscription posture
   * this backend exists for — then retry once.
   */
  async #sessionNew(cwd: string): Promise<{ sessionId?: string; models?: unknown }> {
    const params = { cwd, mcpServers: this.#buildMcpServers() };
    try {
      return (await this.#proc!.request("session/new", params)) as { sessionId?: string; models?: unknown };
    } catch (err) {
      if (this.#authenticated || this.#authMethods.length === 0 || this.#spec.authenticate === false) throw err;
      const preferred =
        this.#authMethods.find((m) => m.includes("oauth")) ?? this.#authMethods[0]!;
      await this.#proc!.request("authenticate", { methodId: preferred });
      this.#authenticated = true;
      return (await this.#proc!.request("session/new", params)) as { sessionId?: string; models?: unknown };
    }
  }

  /**
   * MCP servers to mount on session/new. Empty unless memory is enabled, in
   * which case we mount the shared in-daemon endpoint over ACP's HTTP transport
   * (`{type:"http"}` → gemini's StreamableHTTPClientTransport), scoped by a
   * freshly-minted bearer token. gemini-cli then exposes recall/recall_file/
   * timeline/get_episode as `${MEMORY_MCP_SERVER_NAME}__*` tools it can call.
   */
  #buildMcpServers(): Array<Record<string, unknown>> {
    const servers: Array<Record<string, unknown>> = [];
    const mount = this.#memoryMcp;
    if (mount) {
      // Re-mint each session/new: the token is the per-session tenant scope, and
      // resetToNewSession/re-auth-retry may create more than one backing session.
      if (this.#memoryToken) mount.endpoint.revoke(this.#memoryToken);
      this.#memoryToken = mount.endpoint.mint({
        ...(this.#spec.compactMemoryDeclarations ? { compactDeclarations: true } : {}),
        workspaceId: this.#workspaceId,
        sessionId: this.#sessionId,
      });
      servers.push({
        type: "http",
        name: MEMORY_MCP_SERVER_NAME,
        url: mount.url,
        headers: [{ name: "Authorization", value: `Bearer ${this.#memoryToken}` }],
      });
    }
    // Role-scoped goal blackboard (collaboration children). Deliberately NO
    // mint/revoke here, unlike memory above: the SessionManager owns this
    // token's lifetime, because the scope it encodes belongs to the
    // collaboration rather than to a backing session that resetToNewSession
    // may recreate. Re-minting per backing session would hand this child a
    // second live token the manager can't revoke at teardown.
    const bb = this.#blackboardMcp?.();
    if (bb) {
      servers.push({
        type: "http",
        name: BLACKBOARD_MCP_SERVER_NAME,
        url: bb.url,
        headers: [{ name: "Authorization", value: `Bearer ${bb.token}` }],
      });
    }
    // The sandbox's ask for a directory to write (sandbox/request-directory.ts): the session's token.
    const sbx = this.#sandboxMcp?.();
    if (sbx) {
      servers.push({
        type: "http",
        name: SANDBOX_MCP_SERVER_NAME,
        url: sbx.url,
        headers: [{ name: "Authorization", value: `Bearer ${sbx.token}` }],
      });
    }
    // Registry servers — native mount (gemini-cli owns its MCP client). ACP's
    // McpServer shape: http → {type,url,headers[]}; stdio → {command,args,env[]}
    // (env/headers are {name,value} pairs, mirroring the memory http mount).
    const reg = this.#mcpRegistry;
    if (reg) {
      for (const spec of reg.forNativeMount(this.id)) {
        const t = spec.transport;
        if (t.kind === "http") {
          const headers = Object.entries(t.headers ?? {}).map(([name, value]) => ({ name, value }));
          if (t.bearerTokenEnv) {
            const tok = process.env[t.bearerTokenEnv];
            if (tok) headers.push({ name: "Authorization", value: `Bearer ${tok}` });
          }
          servers.push({ type: "http", name: spec.name, url: t.url, headers });
        } else if (t.kind === "stdio") {
          const env = Object.entries(resolveEnvMap(t.env ?? {}, process.env)).map(([name, value]) => ({ name, value }));
          servers.push({ name: spec.name, command: t.command, args: t.args ?? [], env });
        }
      }
    }
    // OAuth registry servers, through the daemon's relay (#396): the proxy
    // token rides in the ACP request's headers, in-process — never in an env
    // var the agent's shell would inherit. Re-minted per backing session.
    const proxied = this.#proxy.renew();
    for (const server of proxied?.servers ?? []) {
      servers.push({
        type: "http",
        name: server.name,
        url: server.url,
        headers: [{ name: "Authorization", value: `Bearer ${proxied!.token}` }],
      });
    }
    return servers;
  }

  /**
   * Workstream isolation (G1): the names of the MCP servers codeoid mounts on
   * session/new (built-ins, native mounts, the relay's), for an agent that
   * also loads servers from its own settings to be kept to these. Null when
   * the session isn't isolated.
   */
  #isolatedMcpNames(): string[] | null {
    const reg = this.#mcpRegistry;
    if (!reg?.isolated) return null;
    const names = new Set<string>();
    if (this.#memoryMcp) names.add(MEMORY_MCP_SERVER_NAME);
    if (this.#blackboardMcp?.()) names.add(BLACKBOARD_MCP_SERVER_NAME);
    if (this.#sandboxMcp?.()) names.add(SANDBOX_MCP_SERVER_NAME);
    for (const s of reg.forNativeMount(this.id)) names.add(s.name);
    for (const s of reg.relayFor(this.id)) names.add(s.name);
    return [...names];
  }

  #push(event: ProviderEvent): void {
    const queue = this.#turnQueue;
    if (!queue || queue.closed) return;
    try {
      queue.push(event);
    } catch {
      /* closed between check and push */
    }
  }

  #onNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const update = params.update as Record<string, unknown> | undefined;
    if (!update) return;

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (text) this.#push({ type: "text_delta", content: text });
        break;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        if (text) this.#push({ type: "thinking_delta", content: text });
        break;
      }
      case "tool_call": {
        const id = String(update.toolCallId ?? "");
        if (!id || this.#announcedTools.has(id)) break;
        this.#announcedTools.add(id);
        this.#push({
          type: "tool_start",
          toolId: id,
          sdkToolUseId: id,
          name: acpToolName(update),
          input: acpToolInput(update),
          approvalId: `acp-${id}`,
        });
        break;
      }
      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        const status = update.status as string | undefined;
        if (!id || (status !== "completed" && status !== "failed")) break;
        this.#push({
          type: "tool_complete",
          sdkToolUseId: id,
          output: toolCallOutput(update),
          success: status === "completed",
          ...toolCompleteImages(update.content),
        });
        this.#announcedTools.delete(id);
        break;
      }
      default:
        break; // plan / available_commands / mode updates — future slices
    }
  }

  async #onServerRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "session/request_permission") {
      const canUseTool = this.#canUseTool;
      const options = (params.options ?? []) as Array<{ optionId?: string; kind?: string }>;
      const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
      const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
      // Fail closed: without a wired gate, reject (or cancel if the agent
      // offered no reject option).
      if (!canUseTool || !allow) {
        return reject?.optionId
          ? { outcome: { outcome: "selected", optionId: reject.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }

      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      const id = String(toolCall.toolCallId ?? `perm-${Date.now()}`);
      if (!this.#announcedTools.has(id)) {
        this.#announcedTools.add(id);
        this.#push({
          type: "tool_start",
          toolId: id,
          sdkToolUseId: id,
          name: acpToolName(toolCall),
          input: acpToolInput(toolCall),
          approvalId: `acp-${id}`,
        });
      }
      const verdict = await canUseTool(id, `acp-${id}`, acpToolName(toolCall), acpToolInput(toolCall, false));
      if (verdict.behavior === "allow") {
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
      return reject?.optionId
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    // fs/* and terminal/* were declined at initialize; anything else is
    // refused rather than guessed (fail closed).
    throw new Error(`codeoid does not handle ACP request: ${method}`);
  }
}

/**
 * Google's gemini-cli over ACP (`gemini --acp`). Auth is its own login or a
 * Gemini API key / Vertex (an account's overlay home); thinking effort is a
 * settings value read at startup, so a change rebuilds it (#417).
 */
export class GeminiAcpProvider extends AcpProvider {
  constructor(init: GeminiAcpProviderInit) {
    const command = init.command;
    const argsPrefix = init.argsPrefix ?? [];
    super(init, {
      id: "gemini-cli",
      displayName: "Gemini CLI (Google)",
      name: "gemini-cli",
      effortChange: "restart",
      async launch(ctx) {
        // The account's own GEMINI_CLI_HOME (an overlay selecting its auth type).
        // ...and, for a thinking effort, an overlay of that whose settings set it (#417).
        // Then the caller's extra env, which can't override either (withExtraEnv).
        let env = withExtraEnv(applyGeminiCliEffort(ctx.opts.effort, applyGeminiCliAccount(ctx.account, buildGeminiCliEnv())), ctx.extraEnv);
        // The OS sandbox (#448): the CLI's whole process starts inside the
        // session's, in a private copy of its ~/.gemini (backend-home.ts: its
        // login a private copy written back, its chats the session's own), its program readable.
        const rt = ctx.sandbox;
        let handle: SandboxHandle | null = null;
        if (rt?.plan.wrapsBackend) {
          const root = rt.privateHome("gemini-cli");
          mkdirSync(join(root, ".gemini"), { mode: 0o700 });
          const own = preparePrivateHome(join(defaultGeminiCliRoot(env), ".gemini"), join(root, ".gemini"), GEMINI_CLI_HOME_LAYOUT, { state: rt.stateDir("gemini-cli") });
          env = { ...env, GEMINI_CLI_HOME: root };
          // Closed when the CLI exits: a login it refreshed is written back then.
          handle = withLoginsSynced(await rt.open([root, ...own.writable], { readable: [...own.readable, ...programLocations(command, argsPrefix)] }), own, rt.warn);
        }
        // Workstream isolation (G1): the Gemini CLI also loads MCP servers from
        // its own settings (`~/.gemini/settings.json`, a project's `.gemini/`)
        // and its extensions. `--allowed-mcp-server-names` keeps it to the
        // names codeoid mounts — an empty list would mean "no filter", so none
        // mounted names one that isn't.
        const isolation = ctx.isolatedMcpNames ? ["--allowed-mcp-server-names", ...allowedMcpNames(ctx.isolatedMcpNames)] : [];
        return { command, args: [...argsPrefix, ...isolation, "--acp"], env, handle };
      },
    });
  }
}

/** ACP session/new's `models`, when the agent sent a usable list. */
function acpModels(raw: unknown): AcpSessionModels | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { availableModels?: unknown; currentModelId?: unknown };
  if (!Array.isArray(r.availableModels)) return null;
  const availableModels = r.availableModels
    .filter((m): m is { modelId: string; name?: unknown; description?: unknown } => !!m && typeof m === "object" && typeof (m as { modelId?: unknown }).modelId === "string")
    .map((m) => ({
      modelId: m.modelId,
      ...(typeof m.name === "string" ? { name: m.name } : {}),
      ...(typeof m.description === "string" ? { description: m.description } : {}),
    }));
  if (availableModels.length === 0) return null;
  return { availableModels, ...(typeof r.currentModelId === "string" ? { currentModelId: r.currentModelId } : {}) };
}

/**
 * A prompt result's `usage`, as an agent that sends one reports it; null when
 * absent or unusable. The Antigravity CLI's (agy 1.5.25), checked against its
 * `totalTokens`: `inputTokens` already excludes the cached reads, and
 * `outputTokens` already includes the thinking (`thoughtTokens` is a part of
 * it, not an addition) — so they map one to one.
 */
export function acpUsage(raw: unknown): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  if (![u.inputTokens, u.outputTokens].some((v) => typeof v === "number")) return null;
  return {
    inputTokens: n(u.inputTokens),
    outputTokens: n(u.outputTokens),
    cacheReadTokens: n(u.cachedReadTokens),
    cacheCreationTokens: n(u.cachedWriteTokens),
  };
}

/**
 * What the gate (and the card) is shown of an ACP tool call: its `rawInput`
 * (the Gemini CLI sends none), plus the files the call says it touches —
 * its `locations` (`{path, line?}`) and its diffs' `path` — as `locations`,
 * so an edit is judged by where it writes (held-writes.ts). A call with
 * neither names no path.
 */
export function acpToolInput(toolCall: Record<string, unknown>, withTitle = true): Record<string, unknown> {
  const raw =
    toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : null;
  const paths: string[] = [];
  const pathOf = (v: unknown) => {
    const p = v && typeof v === "object" ? (v as { path?: unknown }).path : undefined;
    if (typeof p === "string" && p.length > 0 && !paths.includes(p)) paths.push(p);
  };
  if (Array.isArray(toolCall.locations)) for (const l of toolCall.locations) pathOf(l);
  if (Array.isArray(toolCall.content)) for (const c of toolCall.content) if ((c as { type?: unknown } | null)?.type === "diff") pathOf(c);
  const cleanTitle =
    typeof toolCall.title === "string"
      ? toolCall.title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200)
      : "";
  const displayTitle =
    withTitle && (toolCall.kind === "other" || toolCall.kind === undefined) && cleanTitle.length > 0
      ? cleanTitle
      : undefined;
  const rawHasTitle =
    raw !== null &&
    (typeof raw.title === "string" ? raw.title.trim().length > 0 : raw.title !== undefined && raw.title !== null);
  const base =
    raw && displayTitle
      ? rawHasTitle
        ? { ...raw }
        : { ...raw, title: displayTitle }
      : (raw ?? (withTitle ? { title: cleanTitle } : {}));
  if (paths.length === 0) return base;
  const own = Array.isArray(base.locations) ? base.locations : [];
  return { ...base, locations: [...own, ...paths] };
}

/** ACP tool kinds ("execute", "edit", "read", …) → codeoid tool names. */
function acpToolName(toolish: Record<string, unknown>): string {
  const kind = toolish.kind as string | undefined;
  if (kind === "execute") return "Bash";
  if (kind === "edit") return "acp_edit";
  if (kind === "read") return "Read";
  if (kind === "fetch") return "WebFetch";
  return `acp_${kind ?? "tool"}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  const c = content as { type?: string; text?: string } | undefined;
  return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

function toolCallOutput(update: Record<string, unknown>): string {
  if (update.rawOutput !== undefined) {
    return typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput);
  }
  const content = update.content as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(content)) {
    return content
      .map((block) => contentText((block as { content?: unknown }).content ?? block))
      .filter((t) => t.length > 0)
      .join("\n");
  }
  return "";
}

/**
 * The names a CLI with an MCP allowlist (the Gemini CLI, Qwen) is started
 * with under workstream isolation: exactly codeoid's, sorted. Never empty —
 * an empty list means "no filter" to them — so none gives one no server has.
 */
export function allowedMcpNames(names: Iterable<string>): string[] {
  const list = [...new Set(names)].sort();
  return list.length > 0 ? list : ["codeoid-isolated-none"];
}

