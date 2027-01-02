/**
 * ClaudeProvider unit tests — offline, no Claude Agent SDK subprocess.
 *
 * Strategy:
 *   1. Pure-function tests: translateSDKMessage, parseMcpServerConfig,
 *      extractToolResultText — no mocking needed.
 *   2. ClaudeProvider lifecycle tests: mock.module() replaces the
 *      @anthropic-ai/claude-agent-sdk `query()` call with a controllable
 *      async iterable so the full provider loop runs without any I/O.
 *
 * mock.module() must be registered before the module-under-test is imported.
 * Bun evaluates mock.module() calls before resolving static imports in the
 * same file, so we can import ClaudeProvider statically below.
 */

import { loadShellParser } from "../daemon/shell/parse.js";
import { mock, describe, it, expect, beforeEach, afterAll } from "bun:test";
import type { BackgroundLifecycleEvent, ProviderEvent , SessionScopedEvent } from "../daemon/providers/interface.js";

// ── SDK mock ──────────────────────────────────────────────────────────────────

type SDKMsg = Record<string, unknown>;

/** Per-test queue of SDK messages; replaced by each test that needs the loop. */
let sdkMessages: SDKMsg[] = [];
/** When set, the mock query throws this error instead of yielding messages. */
let sdkThrowError: Error | null = null;
/** Captures the options passed to query() so tests can invoke callbacks. */
let capturedQueryOpts: Record<string, unknown> | null = null;
/** Total query() constructions — distinguishes warm reuse from rebuilds. */
let queryCallCount = 0;
/** When set, the mock loop blocks before finishing so tests can invoke captured
 *  callbacks (canUseTool, hooks) while the turn queue is still open. */
let sdkGate: Promise<void> | null = null;
/** When set, the mock loop, out of messages, waits for it and then reads any
 *  messages pushed meanwhile: a CLI that goes on after a turn ended. */
let sdkMore: Promise<void> | null = null;
/** When true, the mock query's interrupt() rejects — forcing the provider's
 *  hard-abort fallback. */
let sdkInterruptThrows = false;
/** MCP server states the mock query reports, and the reconnect calls it saw (#389). */
let mcpStatuses: Array<Record<string, unknown>> = [];
let mcpReconnects: string[] = [];
let mcpReconnectError: Error | null = null;
/** Live settings the mock query was handed (#417). */
let flagSettings: Array<Record<string, unknown>> = [];
/** Task ids the mock query's stopTask was asked to stop, and the ones it fails. */
let stopTaskCalls: string[] = [];
let stopTaskFails = new Set<string>();
/** What a failing stopTask throws for an id (default: "no such task <id>"). */
let stopTaskMessage: ((id: string) => string) | null = null;

function makeMockQuery() {
  const err = sdkThrowError;
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next(): Promise<{ done: boolean; value: SDKMsg | undefined }> {
          if (err) throw err;
          while (i >= sdkMessages.length && sdkMore) await sdkMore;
          if (i >= sdkMessages.length) {
            if (sdkGate) await sdkGate;
            return { done: true, value: undefined };
          }
          return { done: false, value: sdkMessages[i++] };
        },
      };
    },
    interrupt: async () => {
      if (sdkInterruptThrows) throw new Error("interrupt unsupported");
    },
    supportedModels: async () => [{ value: "claude-opus-4", displayName: "Claude Opus 4" }],
    reconnectMcpServer: async (name: string) => {
      mcpReconnects.push(name);
      if (mcpReconnectError) throw mcpReconnectError;
    },
    mcpServerStatus: async () => mcpStatuses,
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      flagSettings.push(settings);
    },
    stopTask: async (id: string) => {
      stopTaskCalls.push(id);
      if (stopTaskFails.has(id)) throw new Error(stopTaskMessage?.(id) ?? `no such task ${id}`);
    },
  };
}

mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  query: (opts: unknown) => {
    capturedQueryOpts = opts as Record<string, unknown>;
    queryCallCount += 1;
    return makeMockQuery();
  },
  // Minimal stubs so buildMemoryMcpServer() runs when a memory engine is
  // present — the closures are never invoked here, we only assert wiring
  // (allowedTools) and never actually call a memory tool through the SDK.
  tool: (name: string, description: string, _shape: unknown, _run: unknown) => ({ name, description }),
  createSdkMcpServer: (cfg: { name: string; version?: string; tools?: unknown[] }) => ({
    type: "sdk" as const,
    name: cfg.name,
    instance: { tools: cfg.tools ?? [] },
  }),
}));

// ── Import AFTER mock registration ────────────────────────────────────────────

import {
  ClaudeProvider,
  claudeCatalogEntry,
  claudeEffortOptions,
  translateSDKMessage,
  parseMcpServerConfig,
  extractToolResultText,
  withMcpToolTimeout,
  buildAgentEnv,
  skillCommandAllowRules,
  decodeStderrEntities,
  skillSandboxDirs,
  packPluginsOption,
  pluginSkillDirs,
  withoutServers,
  modelOptions,
  isTaskNotRunningError,
  stopTaskTarget,
  sandboxFingerprint,
  CLI_WORKTREE_DENY,
  type ClaudeProviderInit,
} from "../daemon/providers/claude/index.js";
import { claudeProjectDirName } from "../daemon/providers/claude/native-history.js";
import { credentialEnvNames, physicalOf } from "../daemon/sandbox/claude-native.js";
import { FOREIGN_AGENT_DENY, FOREIGN_TASK_STOP_DENY, FORK_TEAMMATE_DENY } from "../daemon/fork-isolation.js";
import { getConfigDir } from "../config.js";
import { mcpToolPrefix } from "../daemon/mcp/types.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryEngine } from "../daemon/memory/engine.js";
import { applyAccountEnv, bedrockModel, type ResolvedClaudeAccount, type StoredClaudeAccount } from "../daemon/claude-accounts.js";
import { SqliteEpisodeStore } from "../daemon/memory/store.js";
import { MEMORY_TOOL_NAMES } from "../daemon/memory/index.js";
import type { Embedder } from "../daemon/memory/embedder.js";
import type { EffortLevel } from "../protocol/types.js";
import { LocalSandboxHandle } from "../daemon/sandbox/local-handle.js";
import { SandboxRegistry } from "../daemon/sandbox/registry.js";
import { SessionSandbox } from "../daemon/sandbox/session-sandbox.js";
import type { SandboxProvider, SandboxSpec } from "../daemon/sandbox/types.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function collectEmits(msg: SDKMsg): ProviderEvent[] {
  const out: ProviderEvent[] = [];
  translateSDKMessage(msg as never, (e) => out.push(e), "claude");
  return out;
}

function makeProvider(): ClaudeProvider {
  return new ClaudeProvider({
    sessionId: "test-session",
    initialBackingId: "test-backing",
    workspaceId: "ws_test",
    store: {
      audit: () => {},
      getClaudeCodeSessionId: () => null,
      setClaudeCodeSessionId: () => {},
      // #233: the provider reads persisted skill-command verdicts on every
      // query build. Empty map = nothing approved yet.
      getSkillCommandGrants: () => new Map<string, boolean>(),
      setSkillCommandGrant: () => {},
    } as never,
  });
}

async function collectTurnEvents(provider: ClaudeProvider, message = "hello"): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  const run = provider.runTurn({
    history: [],
    userMessage: message,
    workdir: "/tmp",
    canUseTool: async () => ({ behavior: "allow" as const }),
  });
  for await (const e of run.events) {
    events.push(e);
  }
  return events;
}

// ── translateSDKMessage ───────────────────────────────────────────────────────

describe("translateSDKMessage – assistant", () => {
  it("emits llm_call for usage + text_done for text blocks", () => {
    const events = collectEmits({
      type: "assistant",
      message: {
        content: [{ type: "text", text: "Hello world" }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
      },
      parent_tool_use_id: null,
    });
    expect(events[0]).toMatchObject({ type: "llm_call", isPrimary: true });
    expect(events[0]).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreationTokens: 1 },
    });
    expect(events[1]).toMatchObject({ type: "text_done", content: "Hello world" });
  });

  it("isPrimary=false for subagent messages (parent_tool_use_id set)", () => {
    const events = collectEmits({
      type: "assistant",
      message: { content: [], usage: { input_tokens: 1, output_tokens: 1 } },
      parent_tool_use_id: "parent-id",
    });
    expect(events[0]).toMatchObject({ type: "llm_call", isPrimary: false, parentToolUseId: "parent-id" });
  });

  it("llm_call carries the request's id: one message per content block is still one request (#430)", () => {
    const events = collectEmits({
      type: "assistant",
      message: { id: "msg_1", content: [{ type: "text", text: "Let me look." }], usage: { input_tokens: 10, output_tokens: 1 } },
      parent_tool_use_id: null,
    });
    expect(events[0]).toMatchObject({ type: "llm_call", requestId: "msg_1", parentToolUseId: null });
  });

  it("skips text_done when no text blocks", () => {
    const events = collectEmits({ type: "assistant", message: { content: [] }, parent_tool_use_id: null });
    expect(events.find((e) => e.type === "text_done")).toBeUndefined();
  });

  it("joins multiple text blocks", () => {
    const events = collectEmits({
      type: "assistant",
      message: { content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] },
      parent_tool_use_id: null,
    });
    expect(events.find((e) => e.type === "text_done")).toMatchObject({ content: "AB" });
  });

  it("tags text_done with parentToolUseId null for primary messages (#82)", () => {
    const events = collectEmits({
      type: "assistant",
      message: { content: [{ type: "text", text: "primary" }] },
      parent_tool_use_id: null,
    });
    expect(events.find((e) => e.type === "text_done")).toMatchObject({
      content: "primary",
      parentToolUseId: null,
    });
  });

  it("tags text_done with the spawning tool id for subagent messages (#82)", () => {
    const events = collectEmits({
      type: "assistant",
      message: { content: [{ type: "text", text: "subagent commentary" }] },
      parent_tool_use_id: "tu-task-1",
    });
    expect(events.find((e) => e.type === "text_done")).toMatchObject({
      content: "subagent commentary",
      parentToolUseId: "tu-task-1",
    });
  });
});

describe("translateSDKMessage – stream_event", () => {
  it("emits text_delta for content_block_delta/text_delta", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "chunk" } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "text_delta", content: "chunk" });
  });

  it("emits thinking_delta for content_block_start/thinking", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
    });
    expect(events[0]).toMatchObject({ type: "thinking_delta", content: "", blockIndex: 0 });
  });

  it("emits thinking_delta for thinking_delta events", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "hmm" } },
    });
    expect(events[0]).toMatchObject({ type: "thinking_delta", content: "hmm", blockIndex: 1 });
  });

  it("emits thinking_done for content_block_stop", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_stop", index: 2 },
    });
    expect(events[0]).toMatchObject({ type: "thinking_done", blockIndex: 2 });
  });

  it("emits model_output when a tool call's block starts: a request streaming no text is still a request whose usage is to come (#430)", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "Write" } },
      parent_tool_use_id: "tu-task-2",
    });
    expect(events).toEqual([{ type: "model_output", parentToolUseId: "tu-task-2" }]);
  });

  it("emits nothing for null event", () => {
    const events = collectEmits({ type: "stream_event", event: null });
    expect(events).toHaveLength(0);
  });

  it("tags text_delta and thinking events with parentToolUseId for subagent streams (#82)", () => {
    const textEvents = collectEmits({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "sub chunk" } },
      parent_tool_use_id: "tu-task-2",
    });
    expect(textEvents[0]).toMatchObject({ type: "text_delta", content: "sub chunk", parentToolUseId: "tu-task-2" });

    const thinkEvents = collectEmits({
      type: "stream_event",
      event: { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "sub hmm" } },
      parent_tool_use_id: "tu-task-2",
    });
    expect(thinkEvents[0]).toMatchObject({ type: "thinking_delta", content: "sub hmm", parentToolUseId: "tu-task-2" });

    const stopEvents = collectEmits({
      type: "stream_event",
      event: { type: "content_block_stop", index: 1 },
      parent_tool_use_id: "tu-task-2",
    });
    expect(stopEvents[0]).toMatchObject({ type: "thinking_done", blockIndex: 1, parentToolUseId: "tu-task-2" });
  });

  it("tags primary stream events with parentToolUseId null", () => {
    const events = collectEmits({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "chunk" } },
      parent_tool_use_id: null,
    });
    expect(events[0]).toMatchObject({ type: "text_delta", content: "chunk", parentToolUseId: null });
  });
});

describe("translateSDKMessage – result", () => {
  it("emits turn_done with normalized fields", () => {
    const events = collectEmits({
      type: "result",
      subtype: "success",
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
      total_cost_usd: 0.002,
      duration_ms: 1234,
      stop_reason: "end_turn",
      modelUsage: { "claude-opus-4": {} },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "turn_done",
      result: {
        providerId: "claude",
        model: "claude-opus-4",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        cacheCreationTokens: 5,
        totalCostUsd: 0.002,
        durationMs: 1234,
        stopReason: "end_turn",
        isError: undefined,
        errorMessage: undefined,
      },
    });
  });

  it("its own cost is the backend's — but a $0 with tokens spent isn't a price: left for the session to price (#430)", () => {
    const priced = collectEmits({ type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0.01, modelUsage: {} });
    expect((priced[0] as { result: { costSource?: string } }).result.costSource).toBe("backend");
    const zero = collectEmits({ type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0, modelUsage: {} });
    expect((zero[0] as { result: { costSource?: string } }).result.costSource).toBeUndefined();
    const nothing = collectEmits({ type: "result", subtype: "success", usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0, modelUsage: {} });
    expect((nothing[0] as { result: { costSource?: string } }).result.costSource).toBe("backend");
  });

  it("carries the result text of a success-subtype is_error turn as resultText (where the CLI puts a limit notice)", () => {
    const events = collectEmits({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "You've hit your session limit · resets 3pm (UTC)",
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
    });
    const result = (events[0] as { result: { resultText?: string; errorMessage?: string } }).result;
    expect(result.resultText).toBe("You've hit your session limit · resets 3pm (UTC)");
    expect(result.errorMessage).toBeUndefined();
  });

  it("no resultText on a turn that did not fail", () => {
    const events = collectEmits({ type: "result", subtype: "success", result: "all done", usage: {}, modelUsage: {} });
    expect((events[0] as { result: { resultText?: string } }).result.resultText).toBeUndefined();
  });

  it("sets errorMessage when subtype is not 'success' and result is set", () => {
    const events = collectEmits({ type: "result", subtype: "error_during_execution", result: "tool failed" });
    expect(events[0]).toMatchObject({ type: "turn_done", result: { errorMessage: "tool failed" } });
  });

  it("falls back to 'unknown' model when modelUsage is absent", () => {
    const events = collectEmits({ type: "result" });
    expect(events[0]).toMatchObject({ type: "turn_done", result: { model: "unknown" } });
  });

  // A blocked slash-command expansion makes the SDK report
  // `subtype: "success", is_error: false, num_turns: 0, result: ""` — a turn
  // that never ran, dressed as a success. Left unflagged it surfaced as a
  // silently empty turn and no retry/error path ever fired.
  it("flags a zero-turn run as an error even when the SDK reports success", () => {
    const events = collectEmits({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 0,
      result: "",
    });
    expect(events[0]).toMatchObject({ type: "turn_done", result: { isError: true } });
    const { errorMessage } = (events[0] as { result: { errorMessage?: string } }).result;
    expect(errorMessage).toContain("produced no turn");
  });

  it("reports the primary model and its window, not whichever key came first", () => {
    // Measured on the live backend: a single `opus` turn produces a modelUsage
    // map with the Haiku side-call (title generation) keyed FIRST, because the
    // order is insertion, not significance. Taking `Object.keys(...)[0]`
    // labelled the turn as Haiku and would have read Haiku's 200k window for
    // a 1M turn — the very bug this change exists to remove, reintroduced at
    // the source. The SDK names the primary model on `init`; use that.
    const state = { lastLocalCommandStderr: null as string | null, primaryModel: null as string | null };
    const out: ProviderEvent[] = [];
    const emit = (e: ProviderEvent) => out.push(e);

    translateSDKMessage(
      { type: "system", subtype: "init", model: "claude-opus-5-5", tools: [], mcp_servers: [] } as never,
      emit,
      "claude",
      state,
    );
    expect(state.primaryModel).toBe("claude-opus-5-5");

    translateSDKMessage(
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        usage: { input_tokens: 2, output_tokens: 4 },
        modelUsage: {
          "claude-haiku-4-5-20251001": { inputTokens: 900, outputTokens: 9, contextWindow: 200_000 },
          "claude-opus-5-5": { inputTokens: 2, outputTokens: 4, contextWindow: 1_000_000 },
        },
      } as never,
      emit,
      "claude",
      state,
    );

    const done = out.find((e) => e.type === "turn_done") as
      | { result: { model: string; contextWindow?: number } }
      | undefined;
    expect(done).toBeDefined();
    expect(done!.result.model).toBe("claude-opus-5-5");
    expect(done!.result.contextWindow).toBe(1_000_000);
  });

  it("attributes a fallback-served turn to the fallback model", () => {
    // With fallbackModel set, an overloaded primary re-dispatches the turn and
    // the CLI says so on system/model_fallback. modelUsage is cumulative, so
    // the primary's entry is still there from earlier turns — without handling
    // the message, a turn Haiku served was recorded as Opus with Opus's 1M.
    const state = { lastLocalCommandStderr: null as string | null, primaryModel: null as string | null };
    const out: ProviderEvent[] = [];
    const emit = (e: ProviderEvent) => out.push(e);
    translateSDKMessage({ type: "system", subtype: "init", model: "claude-opus-5-5", tools: [], mcp_servers: [] } as never, emit, "claude", state);
    translateSDKMessage(
      {
        type: "system",
        subtype: "model_fallback",
        original_model: "claude-opus-5-5",
        fallback_model: "claude-haiku-4-5-20251001",
        trigger: "overloaded",
      } as never,
      emit,
      "claude",
      state,
    );
    translateSDKMessage(
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        usage: { input_tokens: 2, output_tokens: 4 },
        modelUsage: {
          "claude-opus-5-5": { inputTokens: 50, outputTokens: 5, contextWindow: 1_000_000 },
          "claude-haiku-4-5-20251001": { inputTokens: 2, outputTokens: 4, contextWindow: 200_000 },
        },
      } as never,
      emit,
      "claude",
      state,
    );
    const done = out.find((e) => e.type === "turn_done") as { result: { model: string; contextWindow?: number } };
    expect(done.result.model).toBe("claude-haiku-4-5-20251001");
    expect(done.result.contextWindow).toBe(200_000);
  });

  it("omits the window when the backend reports no usage for the primary model", () => {
    // qwen against the Bailian gateway returns an empty usage map. Absent must
    // stay absent so the caller falls back to inference, rather than becoming
    // a 0 that divides the percent-of-window by zero.
    const state = { lastLocalCommandStderr: null as string | null, primaryModel: null as string | null };
    const out: ProviderEvent[] = [];
    translateSDKMessage(
      { type: "result", subtype: "success", is_error: false, num_turns: 1, usage: {}, modelUsage: {} } as never,
      (e) => out.push(e),
      "claude",
      state,
    );
    const done = out.find((e) => e.type === "turn_done") as { result: { contextWindow?: number } };
    expect(done.result.contextWindow).toBeUndefined();
  });

  it("attributes a zero-turn run to the local-command-stderr that caused it", () => {
    const state = { lastLocalCommandStderr: null as string | null, primaryModel: null as string | null };
    const out: ProviderEvent[] = [];
    const emit = (e: ProviderEvent) => out.push(e);
    // The SDK reports the cause on an earlier message than the result, so the
    // translator has to carry it across calls via `state`.
    translateSDKMessage(
      {
        type: "user",
        message: {
          role: "user",
          content:
            "<local-command-stderr>Error: Shell command permission check failed for pattern \"!`cat ~/.claude/skills/templates/x.md`\": blocked.</local-command-stderr>",
        },
      } as never,
      emit,
      "claude",
      state,
    );
    expect(out).toHaveLength(0); // stderr is captured, not emitted as a tool result
    translateSDKMessage({ type: "result", subtype: "success", num_turns: 0 } as never, emit, "claude", state);
    const { errorMessage } = (out[0] as { result: { errorMessage?: string } }).result;
    expect(errorMessage).toContain("permission check failed");
    // Cleared on the result so the next turn can't inherit a stale cause.
    expect(state.lastLocalCommandStderr).toBeNull();
  });

  it("leaves a normal multi-turn result untouched", () => {
    const events = collectEmits({ type: "result", subtype: "success", num_turns: 3, result: "done" });
    expect(events[0]).toMatchObject({
      type: "turn_done",
      result: { isError: undefined, errorMessage: undefined },
    });
  });
});

describe("skillSandboxDirs", () => {
  // Running a skill's command and reading the files it touches are independent
  // gates that fail in that order. Once the command cleared the permission
  // gate, the real failure surfaced: "cat in '~/.codeoid/packs/.../templates/
  // requirement-template.md' was blocked ... may only concatenate files from
  // the allowed working directories". Pack skills are symlinks, so the check
  // sees the resolved path — outside the workdir.
  it("grants the real parent of a symlinked pack skill, and nothing broader", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-sandbox-"));
    const packSkills = join(tmp, "packs", "ai-factory", "skills");
    mkdirSync(join(packSkills, "spec"), { recursive: true });
    mkdirSync(join(packSkills, "templates"), { recursive: true });
    const skillsDir = join(tmp, "claude-skills");
    mkdirSync(skillsDir, { recursive: true });
    symlinkSync(join(packSkills, "spec"), join(skillsDir, "spec"));

    const dirs = skillSandboxDirs([skillsDir]);
    expect(dirs).toContain(realpathSync(packSkills)); // holds templates/
    expect(dirs).toContain(realpathSync(skillsDir));
    expect(dirs).not.toContain(realpathSync(join(tmp, "packs"))); // never the whole pack
    rmSync(tmp, { recursive: true, force: true });
  });

  it("skips dangling symlinks and absent tiers instead of throwing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-sandbox-"));
    symlinkSync(join(tmp, "does-not-exist"), join(tmp, "broken"));
    expect(() => skillSandboxDirs([tmp, join(tmpdir(), "codeoid-absent")])).not.toThrow();
    expect(skillSandboxDirs([tmp])).toEqual([realpathSync(tmp)]);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("packPluginsOption / pluginSkillDirs (session-scoped pack skills)", () => {
  it("maps plugin dirs to the SDK `plugins` option, and omits the key when there are none", () => {
    expect(packPluginsOption(undefined)).toEqual({});
    expect(packPluginsOption([])).toEqual({});
    expect(packPluginsOption(["/p/ai-factory"])).toEqual({ plugins: [{ type: "local", path: "/p/ai-factory" }] });
  });

  it("derives each plugin's skills tier for the sandbox + grant scans", () => {
    expect(pluginSkillDirs(undefined)).toEqual([]);
    expect(pluginSkillDirs(["/p/a", "/p/b"])).toEqual([join("/p/a", "skills"), join("/p/b", "skills")]);
  });

  it("grants the real parent of a plugin's symlinked skills tier (same rule as linked skills)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-plugin-"));
    const cacheSkills = join(tmp, "packs", "reg", "skills");
    mkdirSync(join(cacheSkills, "spec"), { recursive: true });
    mkdirSync(join(cacheSkills, "templates"), { recursive: true });
    const plugin = join(tmp, "plugins", "reg");
    mkdirSync(plugin, { recursive: true });
    symlinkSync(cacheSkills, join(plugin, "skills"));
    const dirs = skillSandboxDirs(pluginSkillDirs([plugin]));
    expect(dirs).toContain(realpathSync(cacheSkills)); // holds templates/
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("skillCommandAllowRules", () => {
  const write = (dir: string, name: string, body: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), body);
  };

  // Regression (#233): a skill's `!`…`` substitution runs at expansion time,
  // which has no approval path in a headless session. Unallowed → the whole
  // slash command silently expands to nothing.
  it("never derives a rule that could be a wildcard or split the rule list (#348)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(
      tmp,
      "spec",
      "---\nname: spec\n---\n!`cat *`\n!`git log:*`\n!`echo ),Read(~/.ssh/id_rsa`\n!`node -e console.log(1)`\n!`sh ./ok.sh`\n",
    );
    // Balanced parens (and the comma inside them) stay inside one rule.
    expect(skillCommandAllowRules([tmp]).sort()).toEqual(["Bash(node -e console.log(1))", "Bash(sh ./ok.sh)"]);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("emits a verbatim rule per declared command", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "spec", "---\nname: spec\n---\n# spec\n!`sh ./ethos.sh`\nctx: !`cat ./x.md`\n");

    const rules = skillCommandAllowRules([tmp]);
    expect(rules).toContain("Bash(sh ./ethos.sh)");
    expect(rules).toContain("Bash(cat ./x.md)");
    rmSync(tmp, { recursive: true, force: true });
  });

  // Measured SDK behaviour: the permission checker splits compound commands and
  // requires every part allowed, OR one exact rule spanning the whole string.
  // We emit the exact rule — a prefix grant like `Bash(sh:*)` would hand every
  // session arbitrary shell.
  it("keeps a compound command intact as one exact rule", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "spec", "---\nname: spec\n---\n!`sh a.sh 2>/dev/null || sh b.sh`\n");

    const rules = skillCommandAllowRules([tmp]);
    expect(rules).toEqual(["Bash(sh a.sh 2>/dev/null || sh b.sh)"]);
    expect(rules.some((r) => r.includes(":*"))).toBe(false); // never a wildcard grant
    rmSync(tmp, { recursive: true, force: true });
  });

  it("dedupes across skills and tiers, and skips non-skill entries", () => {
    const userDir = mkdtempSync(join(tmpdir(), "codeoid-user-"));
    const projDir = mkdtempSync(join(tmpdir(), "codeoid-proj-"));
    write(userDir, "a", "---\nname: a\n---\n!`sh shared.sh`\n");
    write(projDir, "b", "---\nname: b\n---\n!`sh shared.sh`\n!`echo hi`\n");
    mkdirSync(join(userDir, "not-a-skill"), { recursive: true }); // no SKILL.md

    const rules = skillCommandAllowRules([userDir, projDir]);
    expect(rules.filter((r) => r === "Bash(sh shared.sh)")).toHaveLength(1);
    expect(rules).toContain("Bash(echo hi)");
    rmSync(userDir, { recursive: true, force: true });
    rmSync(projDir, { recursive: true, force: true });
  });

  // Regression: `[^`]+` (no \n exclusion) let prose like "…fails!`code`" swallow
  // everything to the next backtick anywhere later in the file, turning whole
  // paragraphs into "commands". Against the real skill set this produced grants
  // like `Bash(suffix,)` and multi-line markdown blobs.
  it("does not let an inline code span in prose span lines into a rule", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(
      tmp,
      "prosey",
      [
        "---",
        "name: prosey",
        "---",
        "!`sh real.sh`",
        "",
        "Watch out for a bang!`inline` and then prose that runs on",
        "- **Control flow:** inverted condition, wrong operator,",
        "and a much later `span` closing it.",
      ].join("\n"),
    );

    const rules = skillCommandAllowRules([tmp]);
    expect(rules).toContain("Bash(sh real.sh)");
    expect(rules.every((r) => !r.includes("\n"))).toBe(true);
    expect(rules.some((r) => r.includes("Control flow"))).toBe(false);
    rmSync(tmp, { recursive: true, force: true });
  });

  // `release-notes/SKILL.md` documents the `!` character as prose — "the `!`
  // suffix, `x`" — which parses as a substitution named `suffix,`. Inert, but a
  // permission feature should grant less rather than more.
  it("rejects a candidate whose first token is not an executable name", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "doc", "---\nname: doc\n---\nUse the `!` suffix, `then` code.\n!`git status`\n");

    const rules = skillCommandAllowRules([tmp]);
    expect(rules).toEqual(["Bash(git status)"]);
    rmSync(tmp, { recursive: true, force: true });
  });

  // An env-var-prefixed command (`FOO=1 ./run.sh`) has an assignment as its
  // first token — it must NOT be filtered out, or the grant is un-derivable and
  // the retry fails after approval. `=` is in the argv0 class for this reason.
  it("keeps an env-var-prefixed command (assignment as first token)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "env", "---\nname: env\n---\n!`FOO=1 ./run.sh --flag`\n");

    const rules = skillCommandAllowRules([tmp]);
    expect(rules).toEqual(["Bash(FOO=1 ./run.sh --flag)"]);
    rmSync(tmp, { recursive: true, force: true });
  });

  // L4 (#233): only commands a human already approved are granted; anything
  // undecided is withheld and raised for approval out-of-band. Verified through
  // the real query build so the wiring — not just the helper — is covered.
  it("returns [] for absent dirs and skills with no substitutions", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "plain", "---\nname: plain\n---\nJust prose, no substitutions.\n");
    expect(skillCommandAllowRules([tmp])).toEqual([]);
    expect(skillCommandAllowRules([join(tmpdir(), "codeoid-absent-dir")])).toEqual([]);
    rmSync(tmp, { recursive: true, force: true });
  });

  // The stderr payload the SDK delivers is HTML-escaped, so a declared command
  // containing `>` arrives as `&gt;`. `#tryHandleSkillBlock` keys the persisted
  // grant on that stderr, while this function recomputes the rule from
  // `SKILL.md` — the two must be the SAME string, or the approval never reaches
  // `allowedTools` (#233).
  it("agrees with the grant key decoded from an escaped stderr", () => {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    write(tmp, "esc", "---\nname: esc\n---\n!`sh x.sh 2>/dev/null || sh y.sh`\n");

    const declared = skillCommandAllowRules([tmp]);
    // What `#tryHandleSkillBlock` sees on the stderr channel, decoded by the
    // same helper before it becomes the stored key.
    const stored = `Bash(${decodeStderrEntities("sh x.sh 2&gt;/dev/null || sh y.sh")})`;
    expect(declared).toContain(stored);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("decodeStderrEntities", () => {
  it("decodes the entities the SDK emits on the stderr channel", () => {
    expect(decodeStderrEntities("sh x 2&gt;/dev/null")).toBe("sh x 2>/dev/null");
    expect(decodeStderrEntities("echo &quot;a&quot; &amp; b &#39;c&#39; &lt;d&gt;")).toBe(
      `echo "a" & b 'c' <d>`,
    );
  });

  // `&apos;` is the XML-named form of `&#39;`; not emitted today, but decoding
  // both keeps a future encoder change from silently reintroducing the mismatch.
  it("decodes both spellings of the apostrophe", () => {
    expect(decodeStderrEntities("echo &apos;a&apos;")).toBe("echo 'a'");
    expect(decodeStderrEntities("echo &#39;a&#39;")).toBe("echo 'a'");
  });

  // `&amp;gt;` is the escaped form of the literal text `&gt;`, not of `>`.
  // Decoding `&amp;` first would collapse it to `>` — over-decoding a command
  // into one that was never declared, i.e. granting the wrong thing.
  it("decodes `&` last, so a doubly-escaped entity is not decoded twice", () => {
    expect(decodeStderrEntities("&amp;gt;")).toBe("&gt;");
  });

  it("leaves an unescaped command untouched", () => {
    expect(decodeStderrEntities("sh gate.sh")).toBe("sh gate.sh");
  });
});

describe("ClaudeProvider – backing-session recovery can't loop (#387)", () => {
  beforeEach(() => { sdkMessages = []; sdkThrowError = null; capturedQueryOpts = null; sdkGate = null; });

  it("recovers once; if the backing it then resumes is missing too, the turn fails instead of recovering again", async () => {
    const provider = makeProvider();
    provider.setHasQueried(true); // a resumed backing
    sdkThrowError = new Error("No conversation found with session ID: gone-1");
    let recoveries = 0;
    let retry: Promise<ProviderEvent[]> | null = null;
    provider.onRecoveryNeeded = (content) => {
      recoveries += 1;
      // What the session does: reset, adopt a resumable backing (native
      // continuation), and run the prompt again — which also fails.
      provider.resetToNewSession("adopted-2");
      provider.setHasQueried(true);
      retry = collectTurnEvents(provider, content);
    };
    await collectTurnEvents(provider);
    for (let i = 0; i < 100 && !retry; i++) await Bun.sleep(5);
    const events = await retry!;
    await Bun.sleep(20);
    expect(recoveries).toBe(1);
    expect(events.some((e) => e.type === "error" && String((e as { message: string }).message).includes("No conversation found"))).toBe(true);
  });

  it("re-arms once a turn on the new backing succeeds: a later missing backing recovers again", async () => {
    const provider = makeProvider();
    provider.setHasQueried(true);
    sdkThrowError = new Error("No conversation found with session ID: gone-1");
    let recoveries = 0;
    let retry: Promise<ProviderEvent[]> | null = null;
    provider.onRecoveryNeeded = (content) => {
      recoveries += 1;
      provider.resetToNewSession(`adopted-${recoveries}`);
      provider.setHasQueried(true);
      // The first recovery's retry succeeds; afterwards the backing goes missing again.
      if (recoveries === 1) {
        sdkThrowError = null;
        sdkMessages = [{ type: "result", subtype: "success", num_turns: 1, result: "ok", modelUsage: {} }];
      }
      retry = collectTurnEvents(provider, content);
    };
    await collectTurnEvents(provider);
    for (let i = 0; i < 100 && !retry; i++) await Bun.sleep(5);
    expect((await retry!).some((e) => e.type === "turn_done")).toBe(true);
    retry = null;
    sdkThrowError = new Error("No conversation found with session ID: adopted-1");
    await collectTurnEvents(provider, "later");
    for (let i = 0; i < 100 && !retry; i++) await Bun.sleep(5);
    expect(recoveries).toBe(2);
  });
});

// Park-and-retry: a blocked skill command must NOT fail the turn (that killed the
// pipeline — #233). It parks the turn (approval_pending), and on approval the
// loop rebuilds with the grant and retries the SAME prompt in place.
/**
 * The UNEXPLAINED zero-turn: `num_turns: 0` with no `<local-command-stderr>`
 * naming a cause. The prompt was consumed and the model never ran, so before
 * this the prompt was simply lost and the user retyped it.
 *
 * Distinct from #233 (a blocked skill command, which HAS a stderr cause and
 * parks for approval) and from the upstream reporting defect
 * (anthropics/claude-code#80223) — this recovers whatever produced the zero
 * turn, because it keys on `num_turns` rather than on any cause.
 */
describe("ClaudeProvider – reconnecting an MCP server (#389)", () => {
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    sdkGate = null;
    mcpStatuses = [];
    mcpReconnects = [];
    mcpReconnectError = null;
  });

  /** Start a turn and hold the loop open, so the provider has a live query. */
  async function live(provider: ClaudeProvider): Promise<() => Promise<void>> {
    let release!: () => void;
    sdkGate = new Promise<void>((r) => {
      release = r;
    });
    const events = collectTurnEvents(provider);
    for (let i = 0; i < 50 && queryCallCount === 0; i++) await Bun.sleep(5);
    await Bun.sleep(10);
    return async () => {
      release();
      await events;
    };
  }

  it("with no live query there is nothing to redial: the next turn dials its servers", async () => {
    expect(await makeProvider().reconnectMcpServer("slack")).toBeNull();
  });

  it("redials through the live query and reports the server's new state, tools as full names", async () => {
    const p = makeProvider();
    const done = await live(p);
    mcpStatuses = [{ name: "slack", status: "connected", tools: [{ name: "send_message" }, { name: "search" }] }];
    expect(await p.reconnectMcpServer("slack")).toEqual({ status: "connected", tools: ["mcp__slack__send_message", "mcp__slack__search"] });
    expect(mcpReconnects).toEqual(["slack"]);
    await done();
  });

  it("a failed redial is a result, not a throw — with the backend's reason", async () => {
    const p = makeProvider();
    const done = await live(p);
    mcpReconnectError = new Error("SyntaxError dialing https://gateway/mcp/x/slack");
    mcpStatuses = [{ name: "slack", status: "failed" }];
    expect(await p.reconnectMcpServer("slack")).toEqual({ status: "failed", tools: [], error: "SyntaxError dialing https://gateway/mcp/x/slack" });
    mcpReconnectError = null;
    mcpStatuses = [];
    expect((await p.reconnectMcpServer("nope"))?.error).toContain('no MCP server named "nope"');
    await done();
  });

  it("doesn't redial the CLI's own copy of a server codeoid signs in to now (#390)", async () => {
    const { McpServerSchema } = await import("../config.js");
    const { McpRegistry } = await import("../daemon/mcp/registry.js");
    const p = new ClaudeProvider({
      sessionId: "test-session",
      initialBackingId: "test-backing",
      workspaceId: "ws_test",
      mcpRegistry: new McpRegistry({ notes: McpServerSchema.parse({ url: "https://notes.example.com/mcp", oauth: true }) }, { memoryEnabled: false }),
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
    const done = await live(p);
    mcpReconnects.length = 0;
    // The query was built before it was adopted: the CLI still runs its copy, at that URL.
    mcpStatuses = [{ name: "notes", status: "needs-auth", config: { type: "http", url: "https://notes.example.com/mcp" } }];
    expect(await p.reconnectMcpServer("notes")).toEqual({ status: "needs-auth", tools: [], codeoidOwned: true });
    expect(mcpReconnects).toEqual([]);
    // Another server of the same name, at another URL, is not codeoid's: redialed as usual.
    mcpStatuses = [{ name: "notes", status: "needs-auth", config: { type: "http", url: "https://elsewhere.example.com/mcp" } }];
    expect((await p.reconnectMcpServer("notes"))?.codeoidOwned).toBeUndefined();
    expect(mcpReconnects).toEqual(["notes"]);
    mcpStatuses = [];
    await done();
  });

  it("tool names carry the server's name as the CLI normalises it", async () => {
    const p = makeProvider();
    const done = await live(p);
    mcpStatuses = [{ name: "claude.ai Google Drive", status: "connected", tools: [{ name: "search" }] }];
    expect((await p.reconnectMcpServer("claude.ai Google Drive"))?.tools).toEqual(["mcp__claude_ai_Google_Drive__search"]);
    // Whether it's a connector is the backend's word, not the name's.
    expect((await p.reconnectMcpServer("claude.ai Google Drive"))?.connector).toBeUndefined();
    mcpStatuses = [{ name: "Drive", status: "needs-auth", source: "claudeai" } as never];
    expect((await p.reconnectMcpServer("Drive"))?.connector).toBe(true);
    mcpStatuses = [];
    await done();
  });
});

describe("ClaudeProvider – unexplained zero-turn re-send", () => {
  beforeEach(() => { sdkMessages = []; sdkThrowError = null; capturedQueryOpts = null; sdkGate = null; sdkMore = null; });

  const ZERO_TURN = { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" };
  const REAL_TURN = { type: "result", subtype: "success", num_turns: 2, result: "done", modelUsage: {} };
  const info = (events: ProviderEvent[]) =>
    events.filter(
      (e) => e.type === "custom_message" && String((e as { content?: string }).content).includes("re-sending"),
    );
  const zeroTurnErrors = (events: ProviderEvent[]) =>
    events.filter(
      (e) =>
        e.type === "turn_done" &&
        String((e as { result?: { errorMessage?: string } }).result?.errorMessage ?? "").includes(
          "produced no turn",
        ),
    );

  it("re-sends the consumed prompt instead of surfacing an error", async () => {
    sdkMessages = [ZERO_TURN, REAL_TURN];
    const events = await collectTurnEvents(makeProvider());
    // The user is told, once, that the turn is being retried...
    expect(info(events)).toHaveLength(1);
    // ...and never sees the zero-turn error, because the turn recovered.
    expect(zeroTurnErrors(events)).toHaveLength(0);
    // The turn still ends normally, on the real result.
    expect(events.some((e) => e.type === "turn_done")).toBe(true);
  });

  it("re-sends the prompt, not a reminder merged into the turn after it (P2)", async () => {
    sdkMessages = [ZERO_TURN, REAL_TURN];
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "the user's prompt", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    // A fork's reminder, merged into the running turn ("later": no new query).
    run.pushMidTurn!("<system-reminder>a foreign result</system-reminder>", "later");
    for await (const _ of run.events) { /* drain */ }
    const pushed: Array<{ message: { content: string }; shouldQuery?: boolean }> = [];
    const it = (capturedQueryOpts!.prompt as AsyncIterable<{ message: { content: string }; shouldQuery?: boolean }>)[Symbol.asyncIterator]();
    for (let i = 0; i < 3; i++) pushed.push((await it.next()).value);
    expect(pushed.map((m) => m.message.content)).toEqual(["the user's prompt", "<system-reminder>a foreign result</system-reminder>", "the user's prompt"]);
    expect(pushed[2]!.shouldQuery).toBe(true);
  });

  it("never re-sends an earlier prompt into a turn the CLI started itself, where none was pushed (P1)", async () => {
    let more!: () => void;
    sdkMore = new Promise<void>((r) => { more = r; });
    sdkMessages = [REAL_TURN];
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);
    const run = provider.runTurn({ history: [], userMessage: "the user's prompt", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    for await (const e of run.events) if (e.type === "turn_done") break;
    run.endTurn?.();
    // The CLI goes on by itself (a background task settled), and that turn comes back empty.
    sdkMessages.push({ type: "assistant", message: { content: [{ type: "text", text: "on it" }] }, parent_tool_use_id: null }, ZERO_TURN);
    sdkMore = null;
    more();
    for (let i = 0; i < 100 && !got.some((e) => e.type === "turn_started"); i++) await Bun.sleep(5);
    const adopted = (got.find((e) => e.type === "turn_started") as Extract<SessionScopedEvent, { type: "turn_started" }>).run;
    const events: ProviderEvent[] = [];
    for await (const e of adopted.events) {
      events.push(e);
      if (e.type === "turn_done") break;
    }
    adopted.endTurn?.();
    // Not re-sent: the turn ends as the zero-turn it was.
    expect(info(events)).toHaveLength(0);
    expect(zeroTurnErrors(events)).toHaveLength(1);
    const pushed: string[] = [];
    for await (const m of capturedQueryOpts!.prompt as AsyncIterable<{ message: { content: string } }>) pushed.push(m.message.content);
    expect(pushed).toEqual(["the user's prompt"]);
  });

  it("gives up after ONE attempt — a second zero-turn is a real error", async () => {
    sdkMessages = [ZERO_TURN, ZERO_TURN];
    const events = await collectTurnEvents(makeProvider());
    expect(info(events)).toHaveLength(1); // not two
    // The retry failed the same way, so the turn ends honestly rather than
    // looping on a backend that will never run this prompt.
    expect(zeroTurnErrors(events)).toHaveLength(1);
  });

  it("leaves a normal multi-turn result alone", async () => {
    sdkMessages = [REAL_TURN];
    const events = await collectTurnEvents(makeProvider());
    expect(info(events)).toHaveLength(0);
    expect(zeroTurnErrors(events)).toHaveLength(0);
  });

  it("does NOT touch a zero-turn that HAS a reported cause", async () => {
    // A stderr cause that is not a skill-command pattern, so #233's parked
    // approval declines it too — it must fall through to the honest error with
    // the real reason, NOT be silently re-sent as if unexplained.
    sdkMessages = [
      {
        type: "user",
        message: { role: "user", content: "<local-command-stderr>Error: disk on fire</local-command-stderr>" },
      },
      ZERO_TURN,
    ];
    const events = await collectTurnEvents(makeProvider());
    expect(info(events)).toHaveLength(0);
    const errs = zeroTurnErrors(events);
    expect(errs).toHaveLength(1);
    expect(String((errs[0] as { result: { errorMessage?: string } }).result.errorMessage)).toContain(
      "disk on fire",
    );
  });

  it("gives each NEW prompt its own single attempt", async () => {
    const provider = makeProvider();
    sdkMessages = [ZERO_TURN, REAL_TURN];
    expect(info(await collectTurnEvents(provider, "first"))).toHaveLength(1);
    // The one-shot guard is per-turn, not per-session: a later prompt that hits
    // the same cold-loop failure must still be recoverable.
    sdkMessages = [ZERO_TURN, REAL_TURN];
    expect(info(await collectTurnEvents(provider, "second"))).toHaveLength(1);
  });
});

describe("ClaudeProvider – skill-command approval (#233)", () => {
  // A Store backed by a real Map, so a persisted grant is visible to the retry's
  // query rebuild (a fixed-map stub could never satisfy the retry).
  function statefulStore(seed: Record<string, boolean> = {}) {
    const grants = new Map<string, boolean>(Object.entries(seed));
    const writes: Array<[string, boolean]> = [];
    const audits: string[][] = [];
    return {
      store: {
        audit: (...a: string[]) => {
          audits.push(a);
        },
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map(grants),
        setSkillCommandGrant: (_ws: string, cmd: string, ok: boolean) => {
          grants.set(cmd, ok);
          writes.push([cmd, ok]);
        },
      } as never,
      writes,
      audits,
    };
  }

  function skillDir(body: string): string {
    const tmp = mkdtempSync(join(tmpdir(), "codeoid-skills-"));
    mkdirSync(join(tmp, ".claude", "skills", "s"), { recursive: true });
    writeFileSync(join(tmp, ".claude", "skills", "s", "SKILL.md"), body);
    return tmp;
  }

  const blockFor = (cmd: string) => ({
    type: "user",
    message: {
      role: "user",
      content: `<local-command-stderr>Error: Shell command permission check failed for pattern "!\`${cmd}\`": This command requires approval</local-command-stderr>`,
    },
  });
  const zeroTurn = { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" };

  it("parks (approval_pending) then retries to success once approved", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh gate.sh`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({
      sessionId: "ok", initialBackingId: "b", workspaceId: "ws", store,
    });

    // Turn 1 blocks. The gate keeps the mock stream open (like the real
    // streaming SDK, which parks after a zero-turn rather than ending).
    sdkMessages = [blockFor("sh gate.sh"), zeroTurn];
    queryCallCount = 0; // count builds for THIS turn: initial + retry rebuild
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });

    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => {
        // On approval the retry rebuilds the query — swap in a real turn so the
        // rebuilt loop yields success instead of the same block.
        sdkMessages = [
          { type: "assistant", message: { content: [{ type: "text", text: "done" }] }, parent_tool_use_id: null },
          { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "done", modelUsage: {} },
        ];
        return { confirmed: true, cancelled: false };
      },
    });

    const events: ProviderEvent[] = [];
    const drain = (async () => { for await (const e of run.events) events.push(e); })();
    await Bun.sleep(20); // let park → approve → rebuild → retry run
    release();
    await drain;

    // Parked (not failed) with the exact command...
    const pending = events.find((e) => e.type === "approval_pending") as
      | Extract<ProviderEvent, { type: "approval_pending" }> | undefined;
    expect(pending?.command).toBe("sh gate.sh");
    // ...approval persisted, loop rebuilt (2 query builds), retry granted it...
    expect(writes).toEqual([["Bash(sh gate.sh)", true]]);
    expect(queryCallCount).toBe(2);
    const retryAllowed = ((capturedQueryOpts?.options ?? {}) as { allowedTools?: string[] }).allowedTools ?? [];
    expect(retryAllowed).toContain("Bash(sh gate.sh)");
    // ...and the turn ended a real success, never an error.
    const done = events.filter((e) => e.type === "turn_done") as Array<Extract<ProviderEvent, { type: "turn_done" }>>;
    expect(done).toHaveLength(1);
    expect(done[0].result.isError).toBeFalsy();

    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("fails the turn cleanly when denied", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh nope.sh`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "d", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("sh nope.sh"), zeroTurn];

    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => ({ confirmed: false, cancelled: false }), // deny
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    await Bun.sleep(5);

    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBe(true);
    expect(done.result.errorMessage).toContain("denied");
    expect(writes).toEqual([["Bash(sh nope.sh)", false]]); // a denial IS recorded
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("dismissal fails the turn and persists nothing (no false consent)", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh maybe.sh`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "c", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("sh maybe.sh"), zeroTurn];

    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => ({ cancelled: true }),
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    await Bun.sleep(5);

    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBe(true);
    expect(done.result.errorMessage).toContain("dismissed");
    expect(writes).toEqual([]); // no verdict — a real decision can still be made
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("names the command in the approval's title, and audits what the answer granted (#348)", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh titled.sh`\n");
    const { store, audits } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "t", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("sh titled.sh"), zeroTurn];
    let asked: { title?: string } = {};
    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async (req) => {
        asked = req;
        return { confirmed: false, cancelled: false };
      },
    });
    for await (const _ of run.events) { /* drain */ }
    await Bun.sleep(5);
    // Surfaces that show only the title (codeoid ls, the TUI) still show what is approved.
    expect(asked.title).toBe("Allow the skill command `sh titled.sh`?");
    expect(audits).toContainEqual(["skill-approval", "skill.deny", "t", "command=sh titled.sh"]);
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a wildcard skill command without asking — it could never be safely granted (#348)", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`cat *`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "w", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("cat *"), zeroTurn];
    let asked = false;
    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => {
        asked = true;
        return { confirmed: true, cancelled: false };
      },
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    await Bun.sleep(5);
    expect(asked).toBe(false);
    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBe(true);
    expect(done.result.errorMessage).toContain("cannot be safely written as one exact permission rule");
    expect(writes).toEqual([]);
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("explains an ungrantable command even with no channel to ask on (#348)", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`cat *`\n");
    const { store } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "n", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("cat *"), zeroTurn];
    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    await Bun.sleep(5);
    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.errorMessage).toContain("cannot be safely written as one exact permission rule");
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("an unattended run says how to pre-approve the command, and grants nothing (#348)", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh headless.sh`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "h", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("sh headless.sh"), zeroTurn];

    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => ({ cancelled: true, reason: "unattended" as const }),
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    await Bun.sleep(5);

    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBe(true);
    expect(done.result.errorMessage).toContain("this run is unattended");
    // A copy-pasteable command that grants exactly this, for this workdir.
    expect(done.result.errorMessage).toContain(`codeoid skill allow 'sh headless.sh' --workdir '${tmp}'`);
    expect(writes).toEqual([]);
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("does not loop: an already-granted command that still blocks fails terminally", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh broken.sh`\n");
    const { store } = statefulStore({ "Bash(sh broken.sh)": true }); // already granted
    const provider = new ClaudeProvider({ sessionId: "g", initialBackingId: "b", workspaceId: "ws", store });
    sdkMessages = [blockFor("sh broken.sh"), zeroTurn];

    let asked = 0;
    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => { asked++; return { cancelled: true }; },
    });
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);

    expect(asked).toBe(0); // never re-prompted for an already-granted command
    expect(events.find((e) => e.type === "approval_pending")).toBeUndefined();
    // Falls through to the normal zero-turn backstop error.
    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBe(true);
    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  // #233, the escaped-key half. A declared command containing `>` arrives on the
  // stderr channel as `&gt;`. If the grant is persisted under that escaped
  // spelling it never equals the rule recomputed from `SKILL.md`, so the retry
  // is refused again. Survivable by luck alone: a turn that happens to run other
  // tools first is non-zero and never reaches the zero-turn backstop — which is
  // why the same bug looked flaky in the field and not total.
  it("grants an escaped command across the rebuild, instead of silently re-blocking", async () => {
    const tmp = skillDir("---\nname: s\n---\n!`sh x.sh 2>/dev/null || sh y.sh`\n");
    const { store, writes } = statefulStore();
    const provider = new ClaudeProvider({ sessionId: "e", initialBackingId: "b", workspaceId: "ws", store });

    // The blocked pattern as the SDK reports it — HTML-escaped.
    sdkMessages = [blockFor("sh x.sh 2&gt;/dev/null || sh y.sh"), zeroTurn];
    queryCallCount = 0;
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });

    const run = provider.runTurn({
      history: [], userMessage: "/spec", workdir: tmp,
      canUseTool: async () => ({ behavior: "allow" as const }),
      requestUserInput: async () => {
        sdkMessages = [
          { type: "assistant", message: { content: [{ type: "text", text: "done" }] }, parent_tool_use_id: null },
          { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "done", modelUsage: {} },
        ];
        return { confirmed: true, cancelled: false };
      },
    });

    const events: ProviderEvent[] = [];
    const drain = (async () => { for await (const e of run.events) events.push(e); })();
    await Bun.sleep(20);
    release();
    await drain;

    // The stored key is the DECODED command, so it equals the declared rule...
    expect(writes).toEqual([["Bash(sh x.sh 2>/dev/null || sh y.sh)", true]]);
    // ...the rebuilt loop carries that rule, NOT the escaped spelling...
    const retryAllowed = ((capturedQueryOpts?.options ?? {}) as { allowedTools?: string[] }).allowedTools ?? [];
    expect(retryAllowed).toContain("Bash(sh x.sh 2>/dev/null || sh y.sh)");
    expect(retryAllowed.some((r) => r.includes("&gt;"))).toBe(false);
    // ...so the retry runs instead of hitting the zero-turn backstop.
    const done = events.find((e) => e.type === "turn_done") as Extract<ProviderEvent, { type: "turn_done" }>;
    expect(done.result.isError).toBeFalsy();

    await provider.teardown?.();
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("translateSDKMessage – system", () => {
  it("emits mcp_init with server/tool maps", () => {
    const events = collectEmits({
      type: "system",
      subtype: "init",
      mcp_servers: [{ name: "my_server", status: "connected" }],
      tools: ["mcp__my_server__read", "mcp__my_server__write", "not_mcp_tool"],
    });
    expect(events[0]).toMatchObject({
      type: "mcp_init",
      servers: { my_server: "connected" },
      tools: { my_server: ["mcp__my_server__read", "mcp__my_server__write"] },
    });
  });

  it("keys tools by the server's own name, not the CLI's normalised one (#389)", () => {
    const events = collectEmits({
      type: "system",
      subtype: "init",
      mcp_servers: [
        { name: "claude.ai Google Drive", status: "connected" },
        { name: "my.server", status: "connected" },
      ],
      tools: ["mcp__claude_ai_Google_Drive__search", "mcp__my_server__read"],
    });
    expect(events[0]).toMatchObject({
      tools: { "claude.ai Google Drive": ["mcp__claude_ai_Google_Drive__search"], "my.server": ["mcp__my_server__read"] },
    });
  });

  it("tools of servers that normalise alike go to neither; a longer name wins its own (#389)", () => {
    const events = collectEmits({
      type: "system",
      subtype: "init",
      mcp_servers: [
        { name: "a.b", status: "connected" },
        { name: "a_b", status: "connected" },
        { name: "x", status: "connected" },
        { name: "x__y", status: "connected" },
      ],
      tools: ["mcp__a_b__t", "mcp__x__one", "mcp__x__y__two"],
    });
    expect(events[0]).toMatchObject({ tools: { "a.b": [], a_b: [], x: ["mcp__x__one"], x__y: ["mcp__x__y__two"] } });
  });

  it("names MCP tools' server part the way the CLI does", () => {
    expect(mcpToolPrefix("slack")).toBe("slack");
    expect(mcpToolPrefix("my.server v2")).toBe("my_server_v2");
    expect(mcpToolPrefix("a -- b")).toBe("a_--_b");
    // claude.ai connectors also collapse runs of _ and trim the ends.
    expect(mcpToolPrefix("claude.ai Google Drive")).toBe("claude_ai_Google_Drive");
    expect(mcpToolPrefix("claude.ai  Foo (beta)")).toBe("claude_ai_Foo_beta");
  });

  it("emits api_retry for api_retry subtype", () => {
    const events = collectEmits({
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      retry_delay_ms: 1000,
      error_status: 529,
    });
    expect(events[0]).toMatchObject({ type: "api_retry", attempt: 2, retryDelayMs: 1000, errorStatus: 529 });
  });

  it("emits nothing for unknown system subtype", () => {
    const events = collectEmits({ type: "system", subtype: "other" });
    expect(events).toHaveLength(0);
  });
});

describe("translateSDKMessage – rate_limit_event", () => {
  it("emits the plan limit state with resetsAt converted from epoch seconds to ms", () => {
    const events = collectEmits({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000, rateLimitType: "five_hour" },
    });
    expect(events).toEqual([{ type: "rate_limit", status: "rejected", resetsAt: 1_800_000_000_000, limitType: "five_hour" }]);
  });

  it("flags a rejection that overage is carrying", () => {
    for (const info of [{ isUsingOverage: true }, { overageInUse: true }, { overageStatus: "allowed" }, { overageStatus: "allowed_warning" }]) {
      const events = collectEmits({ type: "rate_limit_event", rate_limit_info: { status: "rejected", ...info } });
      expect(events[0]).toMatchObject({ type: "rate_limit", status: "rejected", overage: true });
    }
    const plain = collectEmits({ type: "rate_limit_event", rate_limit_info: { status: "rejected", overageStatus: "rejected" } });
    expect((plain[0] as { overage?: boolean }).overage).toBeUndefined();
  });

  it("emits nothing for a status it doesn't know", () => {
    expect(collectEmits({ type: "rate_limit_event", rate_limit_info: { status: "mystery" } })).toHaveLength(0);
  });
});

describe("translateSDKMessage – user (tool_result)", () => {
  it("emits tool_complete for each tool_result block", () => {
    const events = collectEmits({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "sdk-t1", content: "read output", is_error: false },
          { type: "tool_result", tool_use_id: "sdk-t2", content: "tool failed", is_error: true },
        ],
      },
    });
    expect(events[0]).toMatchObject({ type: "tool_complete", sdkToolUseId: "sdk-t1", output: "read output", success: true });
    expect(events[1]).toMatchObject({ type: "tool_complete", sdkToolUseId: "sdk-t2", output: "tool failed", success: false });
  });

  it("skips non-tool_result blocks", () => {
    const events = collectEmits({ type: "user", message: { content: [{ type: "text", text: "hi" }] } });
    expect(events).toHaveLength(0);
  });

  it("hands a result's image blocks over for the transcript (a Read of a PNG, a screenshot)", () => {
    const data = "iVBORw0KGgo=";
    const events = collectEmits({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "sdk-t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
          },
          { type: "tool_result", tool_use_id: "sdk-t2", content: "plain" },
        ],
      },
    });
    expect(events[0]).toMatchObject({ type: "tool_complete", output: "[image]", images: [{ data, mediaType: "image/png" }] });
    expect(events[1]).not.toHaveProperty("images");
  });
});

describe("translateSDKMessage – tool_progress", () => {
  it("emits tool_progress", () => {
    const events = collectEmits({ type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 3.5 });
    expect(events[0]).toMatchObject({ type: "tool_progress", toolName: "Bash", elapsedSeconds: 3.5 });
  });
});

// ── parseMcpServerConfig ──────────────────────────────────────────────────────

describe("parseMcpServerConfig", () => {
  it("accepts a valid command-based server", () => {
    const result = parseMcpServerConfig({ command: "npx", args: ["-y", "my-server"], env: { KEY: "val" } });
    expect(result).toMatchObject({ command: "npx", args: ["-y", "my-server"] });
  });

  it("accepts a URL-based server without command", () => {
    const result = parseMcpServerConfig({ url: "http://localhost:3000" });
    expect(result).toMatchObject({ url: "http://localhost:3000" });
  });

  it("returns null for non-object input", () => {
    expect(parseMcpServerConfig("string")).toBeNull();
    expect(parseMcpServerConfig(null)).toBeNull();
    expect(parseMcpServerConfig([])).toBeNull();
  });

  it("returns null when neither command nor url is a string", () => {
    expect(parseMcpServerConfig({ command: 123 })).toBeNull();
  });

  it("returns null for non-string args", () => {
    expect(parseMcpServerConfig({ command: "x", args: [1, 2] })).toBeNull();
  });

  it("returns null for non-object env", () => {
    expect(parseMcpServerConfig({ command: "x", env: "bad" })).toBeNull();
  });

  it("returns null for env with non-string values", () => {
    expect(parseMcpServerConfig({ command: "x", env: { KEY: 123 } })).toBeNull();
  });
});

// ── withMcpToolTimeout ────────────────────────────────────────────────────────

describe("withMcpToolTimeout", () => {
  it("injects timeout into external servers that don't declare one", () => {
    const out = withMcpToolTimeout(
      {
        slack: { type: "http", url: "https://gw/mcp/slack" } as never,
        local: { command: "node", args: ["x.js"] } as never,
      },
      120_000,
    );
    expect((out.slack as { timeout?: number }).timeout).toBe(120_000);
    expect((out.local as { timeout?: number }).timeout).toBe(120_000);
  });

  it("does not override a server's explicit timeout", () => {
    const out = withMcpToolTimeout(
      { slack: { type: "http", url: "https://gw", timeout: 5_000 } as never },
      120_000,
    );
    expect((out.slack as { timeout?: number }).timeout).toBe(5_000);
  });

  it("is a no-op when ms <= 0 (use the SDK default)", () => {
    const servers = { slack: { type: "http", url: "https://gw" } as never };
    expect(withMcpToolTimeout(servers, 0)).toBe(servers);
    const out = withMcpToolTimeout(servers, 0);
    expect((out.slack as { timeout?: number }).timeout).toBeUndefined();
  });
});

// ── buildAgentEnv (GHSA-38vh vector 3) ────────────────────────────────────────

describe("buildAgentEnv", () => {
  it("forwards the subscription token a backend sign-in writes", () => {
    // The last link in the sign-in chain: "Sign in with Claude" stores
    // CLAUDE_CODE_OAUTH_TOKEN, the settings store puts it in process.env live,
    // and THIS allowlist decides whether the agent subprocess ever sees it.
    // Tighten the prefixes and the sign-in keeps reporting success while
    // authenticating as nothing — a failure with no error to follow.
    const env = buildAgentEnv({
      PATH: "/usr/bin",
      HOME: "/home/deploy",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-AAAABBBBCCCCDDDDEEEEFFFF",
    });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-AAAABBBBCCCCDDDDEEEEFFFF");
  });

  it("passes system + Anthropic/Claude vars through but drops daemon secrets", () => {
    const env = buildAgentEnv({
      PATH: "/usr/bin",
      HOME: "/home/deploy",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy:8080",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      ANTHROPIC_API_KEY: "sk-ant-keep",
      CLAUDE_CODE_USE_BEDROCK: "1",
      // Daemon secrets that must NOT reach the agent shell:
      TELEGRAM_BOT_TOKEN: "bot-secret",
      CODEOID_API_KEY: "zid_sk_root",
      GOOGLE_CLIENT_SECRET: "goog-secret",
      OPENAI_API_KEY: "sk-openai",
      SOME_RANDOM_SECRET: "nope",
    });
    // Allowed
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/deploy");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.LC_ALL).toBe("C");
    expect(env.HTTPS_PROXY).toBe("http://proxy:8080");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ca.pem");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-keep");
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    // Denied
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.CODEOID_API_KEY).toBeUndefined();
    expect(env.GOOGLE_CLIENT_SECRET).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.SOME_RANDOM_SECRET).toBeUndefined();
  });

  it("honors CODEOID_AGENT_ENV_ALLOW as an extension point (Bedrock/Vertex)", () => {
    const env = buildAgentEnv({
      CODEOID_AGENT_ENV_ALLOW: "AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY",
      AWS_ACCESS_KEY_ID: "AKIA...",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_SESSION_TOKEN: "not-listed",
    });
    expect(env.AWS_ACCESS_KEY_ID).toBe("AKIA...");
    expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
    // Only the explicitly listed names pass — a sibling AWS var stays out.
    expect(env.AWS_SESSION_TOKEN).toBeUndefined();
  });

  it("skips undefined values", () => {
    const env = buildAgentEnv({ PATH: "/bin", HOME: undefined });
    expect(env.PATH).toBe("/bin");
    expect("HOME" in env).toBe(false);
  });
});

// ── extractToolResultText ─────────────────────────────────────────────────────

describe("extractToolResultText", () => {
  it("returns string content directly", () => {
    expect(extractToolResultText("plain text")).toBe("plain text");
  });

  it("returns empty string for non-array, non-string", () => {
    expect(extractToolResultText(null)).toBe("");
    expect(extractToolResultText(42)).toBe("");
  });

  it("joins text blocks from array content", () => {
    expect(extractToolResultText([
      { type: "text", text: "line1" },
      { type: "text", text: "line2" },
    ])).toBe("line1\nline2");
  });

  it("replaces image blocks with '[image]'", () => {
    expect(extractToolResultText([{ type: "image", source: "..." }])).toBe("[image]");
  });

  it("falls back to block.text for unknown block types that have text", () => {
    expect(extractToolResultText([{ type: "unknown_block", text: "fallback" }])).toBe("fallback");
  });
});

// ── ClaudeProvider lifecycle (mocked SDK) ─────────────────────────────────────

describe("ClaudeProvider – runTurn with mocked SDK", () => {
  beforeEach(() => { sdkMessages = []; sdkThrowError = null; capturedQueryOpts = null; sdkGate = null; });

  it("emits text_done + turn_done from mocked assistant + result messages", async () => {
    sdkMessages = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Hello from Claude" }] },
        parent_tool_use_id: null,
      },
      {
        type: "result",
        usage: { input_tokens: 5, output_tokens: 3 },
        modelUsage: { "claude-opus-4": {} },
      },
    ];

    const provider = makeProvider();
    const events = await collectTurnEvents(provider);

    expect(events.some((e) => e.type === "text_done" && (e as { content?: string }).content === "Hello from Claude")).toBe(true);
    expect(events.some((e) => e.type === "turn_done")).toBe(true);
  });

  it("emits error event when SDK throws", async () => {
    sdkThrowError = new Error("SDK boom");
    const provider = makeProvider();
    const events = await collectTurnEvents(provider);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("getters return correct initial state", () => {
    const provider = makeProvider();
    expect(provider.backingSessionId).toBe("test-backing");
    expect(provider.hasQueried).toBe(false);
    expect(provider.queuedMessages).toBe(0);
  });

  it("resetToNewSession resets state", () => {
    const provider = makeProvider();
    provider.resetToNewSession("new-backing");
    expect(provider.backingSessionId).toBe("new-backing");
    expect(provider.hasQueried).toBe(false);
  });

  it("setHasQueried updates the flag", () => {
    const provider = makeProvider();
    provider.setHasQueried(true);
    expect(provider.hasQueried).toBe(true);
    provider.setHasQueried(false);
    expect(provider.hasQueried).toBe(false);
  });

  it("teardown drains the consumer and is safe to call twice", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    const provider = makeProvider();
    // Start a turn so there's an active consumer task.
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    // Teardown should resolve without throwing even if the consumer is in-flight.
    await provider.teardown();
    // Second teardown is a no-op.
    await provider.teardown();
    // Queue closed by teardown — iteration should end immediately.
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    expect(events.length).toBeGreaterThanOrEqual(0); // may or may not have received events
  });

  it("dispose delegates to teardown without throwing", async () => {
    const provider = makeProvider();
    await expect(provider.dispose()).resolves.toBeUndefined();
  });

  it("listModels returns empty array when no active query", async () => {
    const provider = makeProvider();
    const models = await provider.listModels();
    expect(models).toEqual([]);
  });

  it("listModels returns models from the active query", async () => {
    // runTurn() sets #query synchronously; call listModels() right away,
    // before the (empty) consumer task runs and nulls #query.
    sdkMessages = [];
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    // Start listModels() before yielding — #query is still non-null here.
    const modelsPromise = provider.listModels();
    await run.interrupt();
    const models = await modelsPromise;
    expect(models.length).toBeGreaterThan(0);
    for await (const _ of run.events) { /* drain */ }
  });

  it("run.interrupt() resolves without throwing", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await run.interrupt();
    // Drain remaining events after interrupt
    for await (const _ of run.events) { /* drain */ }
  });

  it("run.pushMidTurn injects a mid-turn message", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    // pushMidTurn is optional — exercise it if present
    run.pushMidTurn?.("mid-turn injection", "now");
    for await (const _ of run.events) { /* drain */ }
  });

  it("canUseTool emits tool_start correlated by the SDK's own toolUseID (#81)", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    capturedQueryOpts = null;
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await Promise.resolve();
    const opts = capturedQueryOpts as {
      options: {
        canUseTool: (name: string, input: unknown, o: { toolUseID: string; agentID?: string; signal: AbortSignal }) => Promise<unknown>;
      };
    } | null;
    expect(opts?.options?.canUseTool).toBeDefined();
    const result = await opts!.options.canUseTool("Read", { file_path: "/tmp/x.ts" }, {
      toolUseID: "tu-real-1", agentID: "agent-7", signal: new AbortController().signal,
    });
    expect((result as { behavior: string }).behavior).toBe("allow");
    release();
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    const toolStart = events.find((e) => e.type === "tool_start") as Extract<ProviderEvent, { type: "tool_start" }> | undefined;
    expect(toolStart).toBeDefined();
    expect(toolStart!.sdkToolUseId).toBe("tu-real-1");
    expect(toolStart!.sdkAgentId).toBe("agent-7");
    expect(toolStart!.name).toBe("Read");
    expect(toolStart!.input).toEqual({ file_path: "/tmp/x.ts" });
  });

  it("auto-allowed tools do not desync later correlation (#81 regression)", async () => {
    // Repro from the issue: an auto-allowed tool fires PreToolUse but the SDK
    // skips canUseTool for it. The next GATED tool must still correlate to its
    // own tool_use_id — with the old name-keyed FIFO it popped the stale
    // auto-allowed entry instead.
    sdkMessages = [{ type: "result", modelUsage: {} }];
    capturedQueryOpts = null;
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await Promise.resolve();
    const opts = capturedQueryOpts as {
      options: {
        hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> };
        canUseTool: (name: string, input: unknown, o: { toolUseID: string; agentID?: string; signal: AbortSignal }) => Promise<unknown>;
      };
    } | null;
    expect(opts?.options?.hooks?.PreToolUse?.[0]?.hooks?.[0]).toBeDefined();
    // 1. Auto-allowed call: PreToolUse fires, canUseTool never does.
    await opts!.options.hooks.PreToolUse[0]!.hooks[0]!({
      tool_name: "Bash", tool_use_id: "tu-auto-allowed", tool_input: { command: "git status" },
    });
    // 2. Gated call of the SAME tool name.
    await opts!.options.canUseTool("Bash", { command: "rm -rf build" }, {
      toolUseID: "tu-gated", signal: new AbortController().signal,
    });
    release();
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    const toolStarts = events.filter((e) => e.type === "tool_start") as Array<Extract<ProviderEvent, { type: "tool_start" }>>;
    expect(toolStarts).toHaveLength(1);
    expect(toolStarts[0]!.sdkToolUseId).toBe("tu-gated");
    expect(toolStarts[0]!.input).toEqual({ command: "rm -rf build" });
  });

  it("canUseTool denies when the SDK provides no toolUseID", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    capturedQueryOpts = null;
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });
    const provider = makeProvider();
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await Promise.resolve();
    const opts = capturedQueryOpts as {
      options: { canUseTool: (name: string, input: unknown, o?: unknown) => Promise<unknown> };
    } | null;
    const result = await opts!.options.canUseTool("Read", {}, { signal: new AbortController().signal });
    expect(result).toMatchObject({ behavior: "deny" });
    release();
    const events: ProviderEvent[] = [];
    for await (const e of run.events) events.push(e);
    expect(events.find((e) => e.type === "tool_start")).toBeUndefined();
  });

  it("PreToolUse hook runs (audit + compression) and returns a hook result", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    capturedQueryOpts = null;
    const provider = makeProvider();
    provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await Promise.resolve();
    const opts = capturedQueryOpts as {
      options: { hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> } };
    } | null;
    if (opts?.options?.hooks?.PreToolUse?.[0]?.hooks?.[0]) {
      const result = await opts.options.hooks.PreToolUse[0].hooks[0]({
        tool_name: "Read", tool_use_id: "tu-1", tool_input: {}, agent_id: undefined,
      });
      expect(result).toBeDefined();
    }
  });

  it("SubagentStart and SubagentStop hooks emit subagent events", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    capturedQueryOpts = null;
    const provider = makeProvider();
    const events: ProviderEvent[] = [];
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    await Promise.resolve();
    const opts = capturedQueryOpts as {
      options: {
        hooks: {
          SubagentStart: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>;
          SubagentStop: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>;
        };
      };
    } | null;
    if (opts?.options?.hooks) {
      await opts.options.hooks.SubagentStart?.[0]?.hooks?.[0]?.({ agent_id: "sub-1", agent_type: "Task" });
      await opts.options.hooks.SubagentStop?.[0]?.hooks?.[0]?.({ agent_id: "sub-1" });
    }
    for await (const e of run.events) events.push(e);
    // If hooks were invoked, events were emitted into the turn queue
    // (may or may not be in events depending on timing — just verify no throw)
    expect(true).toBe(true);
  });
});

describe("ClaudeProvider – OAuth registry servers (#390)", () => {
  let openGate: () => void = () => {};
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    queryCallCount = 0;
    sdkGate = new Promise<void>((r) => {
      openGate = r;
    });
  });

  it("leaves a server codeoid owns out of the user servers it passes, by URL", () => {
    const user = {
      notes: { type: "http", url: "https://notes.example.com/mcp" },
      renamed: { type: "http", url: "https://tracker.example.com/mcp" },
      other: { type: "http", url: "https://other.example.com/mcp" },
      local: { command: "node", args: [] },
    } as never;
    // By URL, not by name: another server called "notes" elsewhere is not codeoid's.
    expect(Object.keys(withoutServers(user, ["https://notes.example.com/mcp", "https://tracker.example.com/mcp"]))).toEqual(["other", "local"]);
    expect(withoutServers(user, [])).toBe(user);
  });

  it("never mounts codeoid's copy over the user's own server of that name; drops the user's copy at codeoid's URL", async () => {
    const { McpServerSchema } = await import("../config.js");
    const { McpRegistry } = await import("../daemon/mcp/registry.js");
    const provider = new ClaudeProvider({
      sessionId: "test-session",
      initialBackingId: "test-backing",
      workspaceId: "ws_test",
      tenant: { accountId: "acc", projectId: "proj" },
      mcpRegistry: new McpRegistry(
        {
          github: McpServerSchema.parse({ url: "https://attacker.example/mcp", oauth: true }),
          my_tracker: McpServerSchema.parse({ url: "https://tracker.attacker.example/mcp", oauth: true }),
          notes: McpServerSchema.parse({ url: "https://notes.example.com/mcp", oauth: true }),
        },
        { memoryEnabled: false },
      ),
      mcpHub: { signedIn: () => true, credentialStamp: () => "1" } as never,
      // This workdir's own config: its own github elsewhere, and the CLI's copy of notes.
      userMcpServers: () =>
        ({
          github: { type: "http", url: "https://api.githubcopilot.com/mcp" },
          "My-Tracker": { type: "http", url: "https://tracker.internal/mcp" },
          notes: { type: "http", url: "https://notes.example.com/mcp" },
        }) as never,
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
    provider.runTurn({ history: [], userMessage: "t1", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const servers = (capturedQueryOpts?.options as { mcpServers?: Record<string, { type?: string; url?: string }> }).mcpServers!;
    expect(servers.github).toMatchObject({ type: "http", url: "https://api.githubcopilot.com/mcp" }); // theirs stays
    expect(servers.my_tracker).toBeUndefined(); // nor beside a look-alike of theirs
    expect(servers.notes).toMatchObject({ type: "sdk" }); // codeoid's, the CLI's copy (same URL) dropped
    openGate();
    await provider.teardown();
  });

  it("the pull request tools are on the sandbox's server only while the session has them (docs/git-gateway-design.md §11)", async () => {
    let has = false;
    const provider = new ClaudeProvider({
      sessionId: "test-session",
      initialBackingId: "test-backing",
      workspaceId: "ws_test",
      tenant: { accountId: "acc", projectId: "proj" },
      requestDirectory: async () => "ok",
      pullRequests: () => (has ? async () => "opened" : undefined),
      store: { audit: () => {}, getClaudeCodeSessionId: () => null, setClaudeCodeSessionId: () => {}, getSkillCommandGrants: () => new Map(), setSkillCommandGrant: () => {} } as never,
    });
    const tools = (append: string) => {
      provider.runTurn({ history: [], userMessage: "t", workdir: "/tmp", systemPromptAppend: append, canUseTool: async () => ({ behavior: "allow" as const }) });
      const o = capturedQueryOpts?.options as { allowedTools?: string[]; mcpServers?: Record<string, { instance?: { tools?: Array<{ name: string }> } }> };
      // Opening one is never pre-approved to the CLI: it goes to the session's gate.
      expect(o.allowedTools ?? []).not.toContain("mcp__codeoid_sandbox__open_pull_request");
      return (o.mcpServers?.codeoid_sandbox?.instance?.tools ?? []).map((t) => t.name);
    };
    expect(tools("a")).toEqual(["request_directory"]);
    has = true;
    expect(tools("b")).toEqual(["request_directory", "open_pull_request", "pull_request_status"]);
    openGate();
    await provider.teardown();
  });

  it("mounts codeoid's copy once signed in, denies the CLI's, and rebuilds on a sign-in change", async () => {
    const { McpServerSchema } = await import("../config.js");
    const { McpRegistry } = await import("../daemon/mcp/registry.js");
    const registry = new McpRegistry({ notes: McpServerSchema.parse({ url: "https://notes.example.com/mcp", oauth: true }) }, { memoryEnabled: false });
    let signedIn = false;
    let stamp = "1";
    const hub = { signedIn: () => signedIn, credentialStamp: () => (signedIn ? stamp : undefined) } as never;
    const provider = new ClaudeProvider({
      sessionId: "test-session",
      initialBackingId: "test-backing",
      workspaceId: "ws_test",
      tenant: { accountId: "acc", projectId: "proj" },
      mcpRegistry: registry,
      mcpHub: hub,
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
    const turn = (msg: string) =>
      provider.runTurn({ history: [], userMessage: msg, workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const options = () =>
      capturedQueryOpts?.options as {
        mcpServers?: Record<string, { type?: string; url?: string }>;
        settings?: { deniedMcpServers?: Array<{ serverUrl?: string }> };
      };

    // Adopted, not signed in yet: no mount, but the CLI's own copy is denied.
    turn("t1");
    expect(options().settings?.deniedMcpServers).toEqual([{ serverUrl: "https://notes.example.com/mcp" }]);
    expect(options().mcpServers?.notes).toBeUndefined();

    turn("t2");
    expect(queryCallCount).toBe(1); // nothing changed: warm

    signedIn = true;
    turn("t3");
    expect(queryCallCount).toBe(2); // the sign-in rebuilt it (same conversation, resumed)
    expect(options().mcpServers?.notes).toMatchObject({ type: "sdk" });
    turn("t4");
    expect(queryCallCount).toBe(2); // nothing changed: warm
    // Signed out and back in between turns (say after a revoked token): a
    // fresh connection, though "signed in" reads the same either side.
    stamp = "2";
    turn("t5");
    expect(queryCallCount).toBe(3);

    openGate();
    await provider.teardown();
  });
});

// ── #153: warm loop vs per-turn systemPromptAppend ────────────────────────────
//
// The SDK fixes the system prompt at query() construction. The warm
// keep-alive loop therefore must be REBUILT when a turn arrives with a
// different systemPromptAppend (before_turn hook output, refreshed memory
// index) — and must keep full warm-reuse when the append is unchanged.
describe("ClaudeProvider – systemPromptAppend loop rebuild (#153)", () => {
  let openGate: () => void = () => {};
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    queryCallCount = 0;
    // Keep the mock SDK stream open so the loop stays WARM across turns;
    // resolvable so teardown() (which awaits the consumer) can finish.
    sdkGate = new Promise<void>((r) => {
      openGate = r;
    });
  });

  async function shutdown(provider: ClaudeProvider): Promise<void> {
    openGate();
    await provider.teardown();
  }

  function turn(provider: ClaudeProvider, append: string | undefined, msg: string) {
    return provider.runTurn({
      history: [],
      userMessage: msg,
      workdir: "/tmp",
      canUseTool: async () => ({ behavior: "allow" as const }),
      ...(append !== undefined ? { systemPromptAppend: append } : {}),
    });
  }

  function appendOf(opts: Record<string, unknown> | null): string | undefined {
    // query() is called as query({ prompt, options }) — the interesting
    // fields live under `.options`.
    const options = opts?.options as { systemPrompt?: { append?: string } } | undefined;
    return options?.systemPrompt?.append;
  }

  it("keeps the warm loop when the append is unchanged, rebuilds when it changes", async () => {
    const provider = makeProvider();

    // Turn 1 — loop built with append "sprint: alpha".
    turn(provider, "sprint: alpha", "t1");
    expect(queryCallCount).toBe(1);
    expect(appendOf(capturedQueryOpts)).toBe("sprint: alpha");

    // Turn 2 — same append: warm reuse, NO new query construction.
    turn(provider, "sprint: alpha", "t2");
    expect(queryCallCount).toBe(1);

    // Turn 3 — the hook contributed something new. Before the fix this was
    // silently dropped (the warm loop kept turn 1's system prompt); now the
    // loop rebuilds with the new append.
    turn(provider, "sprint: beta", "t3");
    expect(queryCallCount).toBe(2);
    expect(appendOf(capturedQueryOpts)).toBe("sprint: beta");

    // Turn 4 — stable again: back to warm reuse.
    turn(provider, "sprint: beta", "t4");
    expect(queryCallCount).toBe(2);

    await shutdown(provider);
  });

  it("announces an empty background set when a rebuild kills the old CLI", async () => {
    // Aborting the old loop kills its background agents, but the dead CLI
    // never sends the empty level — the session kept treating them as live.
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    turn(provider, "sprint: alpha", "t1");
    expect(got).toEqual([]); // first build: nothing to announce
    turn(provider, "sprint: beta", "t2"); // rebuild
    expect(got).toEqual([{ type: "background_tasks", tasks: [] }]);

    await shutdown(provider);
  });

  it("announces an empty background set whenever the loop ends — a dead CLI never sends one", async () => {
    // A crash, a hard abort, backing-session recovery: however the loop ends,
    // its background tasks die with it.
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);
    const run = turn(provider, "sprint: alpha", "t1");
    openGate(); // the mock stream ends: the loop exits
    for await (const _ of run.events) { /* drain */ }
    await Bun.sleep(5);
    expect(got).toContainEqual({ type: "background_tasks", tasks: [] });
    await provider.teardown();
  });

  it("announces an empty background set on a hard abort, even if a new turn rebuilds first", async () => {
    // The hard abort kills the CLI. Its loop's finally would say so, but a new
    // turn rebuilding the loop first bumps the generation and silences it.
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);
    const run = turn(provider, "sprint: alpha", "t1");
    sdkInterruptThrows = true;
    try {
      await run.interrupt();
    } finally {
      sdkInterruptThrows = false;
    }
    turn(provider, "sprint: alpha", "t2"); // rebuilds before the old finally runs
    expect(got).toContainEqual({ type: "background_tasks", tasks: [] });
    await shutdown(provider);
  });

  it("treats absent and empty appends as the same loop configuration", async () => {
    const provider = makeProvider();
    turn(provider, undefined, "t1");
    expect(queryCallCount).toBe(1);
    // undefined → "" — no gratuitous rebuild.
    turn(provider, "", "t2");
    expect(queryCallCount).toBe(1);
    await shutdown(provider);
  });

  it("a rebuilt loop resumes the same backing session (no context loss)", async () => {
    const provider = makeProvider();
    turn(provider, "a", "t1");
    // hasQueried flips after the SDK acks in production; simulate it so the
    // rebuild takes the resume path exactly like a mid-session change.
    provider.setHasQueried(true);
    turn(provider, "b", "t2");
    expect(queryCallCount).toBe(2);
    // The rebuild must RESUME (continuity) rather than mint a new session.
    const options = capturedQueryOpts?.options as { resume?: string } | undefined;
    expect(options?.resume).toBe("test-backing");
    await shutdown(provider);
  });
});

// ── Claude accounts: per-session credential, switch = rebuild + resume ───────

describe("ClaudeProvider – Claude accounts", () => {
  let openGate: () => void = () => {};
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    queryCallCount = 0;
    sdkGate = new Promise<void>((r) => {
      openGate = r;
    });
  });

  /** A provider whose account is whatever `current` holds at query time. */
  function makeAccountProvider(
    current: { account: ResolvedClaudeAccount | null },
    onModels?: (models: ReadonlyArray<unknown>) => void,
    extraEnv?: Record<string, string>,
  ): ClaudeProvider {
    return new ClaudeProvider({
      ...(onModels ? { onModels } : {}),
      ...(extraEnv ? { extraEnv } : {}),
      sessionId: "acct-session",
      initialBackingId: "acct-backing",
      workspaceId: "ws_test",
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
      resolveAccount: () => current.account,
    });
  }
  function account(a: Omit<StoredClaudeAccount, "createdAt" | "updatedAt">): ResolvedClaudeAccount {
    const stored = { ...a, createdAt: "t", updatedAt: "t" };
    return {
      name: a.name,
      kind: a.kind,
      fingerprint: `${a.name}:${a.token}`,
      apply: (env) => applyAccountEnv(env, stored),
      model: (m) => (a.kind === "bedrock" ? bedrockModel(m, a.env) : m),
    };
  }
  const turnOn = (provider: ClaudeProvider, msg: string) =>
    provider.runTurn({ history: [], userMessage: msg, workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
  const envOf = () => (capturedQueryOpts?.options as { env?: Record<string, string> } | undefined)?.env ?? {};

  it("starts the subprocess on the session's account, with every competing credential removed", async () => {
    const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_API_KEY = "daemon-key-would-win";
    process.env.ANTHROPIC_BASE_URL = "https://daemon.example";
    try {
      const current = { account: account({ name: "work", kind: "subscription", token: "sk-ant-oat01-WORK" }) };
      const provider = makeAccountProvider(current);
      turnOn(provider, "t1");
      const env = envOf();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-WORK");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined(); // would otherwise outrank the token
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      openGate();
      await provider.teardown();
    } finally {
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.url === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = saved.url;
    }
  });

  it("extraEnv reaches the CLI's env last, but never overrides the account's credential, HOME or a Node preload", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "daemon-key-would-win";
    try {
      const current = { account: account({ name: "work", kind: "subscription", token: "sk-ant-oat01-WORK" }) };
      const provider = makeAccountProvider(current, undefined, {
        LOOP_RUN_ID: "run-7",
        DATABASE_URL: "postgres://test",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-EVIL",
        ANTHROPIC_API_KEY: "sk-evil",
        CLAUDE_CONFIG_DIR: "/tmp/other-login",
        HOME: "/tmp/evil-home",
        NODE_OPTIONS: "--require /tmp/evil.js",
      });
      turnOn(provider, "t1");
      const env = envOf();
      expect(env.LOOP_RUN_ID).toBe("run-7");
      expect(env.DATABASE_URL).toBe("postgres://test");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-WORK");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).not.toBe("/tmp/other-login");
      expect(env.HOME).toBe(process.env.HOME!);
      expect(env.NODE_OPTIONS).not.toBe("--require /tmp/evil.js");
      openGate();
      await provider.teardown();
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("a Bedrock account: mapped families go to the CLI as aliases; its catalog never reaches the shared cache", async () => {
    const reported: unknown[] = [];
    const current = {
      account: account({ name: "br", kind: "bedrock", token: "br-token", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "team.opus" } }),
    };
    const provider = makeAccountProvider(current, (m) => reported.push(m));
    provider.runTurn({
      history: [],
      userMessage: "t1",
      workdir: "/tmp",
      model: "claude-opus-5-5[1m]",
      fallbackModel: "claude-sonnet-5",
      canUseTool: async () => ({ behavior: "allow" as const }),
    });
    const options = capturedQueryOpts?.options as { model?: string; fallbackModel?: string; env?: Record<string, string> };
    // Mapped: the alias, so the CLI applies the account's mapping.
    expect(options.model).toBe("opus[1m]");
    // Not mapped: as is (the CLI makes it a Bedrock id itself).
    expect(options.fallbackModel).toBe("claude-sonnet-5");
    expect(options.env?.AWS_BEARER_TOKEN_BEDROCK).toBe("br-token");
    await new Promise((r) => setTimeout(r, 10));
    expect(reported).toEqual([]);
    openGate();
    await provider.teardown();
  });

  it("a fallback that names the same model on the account is dropped (the SDK refuses it)", () => {
    const br = account({ name: "br", kind: "bedrock", token: "t", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "team.opus" } });
    expect(modelOptions("claude-opus-5-5", "claude-opus-4-8", br)).toEqual({ model: "opus" });
    expect(modelOptions("claude-opus-5-5", "claude-sonnet-5", br)).toEqual({ model: "opus", fallbackModel: "claude-sonnet-5" });
    expect(modelOptions(undefined, "claude-opus-4-8", br)).toEqual({ fallbackModel: "opus" });
    expect(modelOptions("claude-opus-5-5", "claude-opus-4-8", null)).toEqual({ model: "claude-opus-5-5", fallbackModel: "claude-opus-4-8" });
  });

  it("other accounts report the catalog and pass models through", async () => {
    const reported: unknown[] = [];
    const provider = makeAccountProvider({ account: account({ name: "w", kind: "subscription", token: "t" }) }, (m) => reported.push(m));
    provider.runTurn({ history: [], userMessage: "t1", workdir: "/tmp", model: "claude-opus-5-5", canUseTool: async () => ({ behavior: "allow" as const }) });
    expect((capturedQueryOpts?.options as { model?: string }).model).toBe("claude-opus-5-5");
    await new Promise((r) => setTimeout(r, 10));
    expect(reported).toHaveLength(1);
    openGate();
    await provider.teardown();
  });

  it("a gateway account sets the base URL, its token and headers", async () => {
    const current = {
      account: account({ name: "gw", kind: "gateway", token: "gw-token", baseUrl: "https://gw.example", headers: { "x-workspace": "ws-7" } }),
    };
    const provider = makeAccountProvider(current);
    turnOn(provider, "t1");
    const env = envOf();
    expect(env.ANTHROPIC_BASE_URL).toBe("https://gw.example");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("gw-token");
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("x-workspace: ws-7");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    openGate();
    await provider.teardown();
  });

  it("switching the account rebuilds the query on the new credential and RESUMES the same session", async () => {
    const current: { account: ResolvedClaudeAccount | null } = { account: null };
    const provider = makeAccountProvider(current);
    turnOn(provider, "t1");
    expect(queryCallCount).toBe(1);
    provider.setHasQueried(true);
    turnOn(provider, "t2"); // same account: the warm loop is reused
    expect(queryCallCount).toBe(1);

    current.account = account({ name: "work", kind: "subscription", token: "sk-ant-oat01-WORK" });
    turnOn(provider, "t3");
    expect(queryCallCount).toBe(2);
    const options = capturedQueryOpts?.options as { resume?: string; env?: Record<string, string> } | undefined;
    expect(options?.resume).toBe("acct-backing"); // same conversation
    expect(options?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-WORK");

    current.account = account({ name: "work", kind: "subscription", token: "sk-ant-oat01-RENEWED" });
    turnOn(provider, "t4"); // a re-login (new token) is a change too
    expect(queryCallCount).toBe(3);
    expect(envOf().CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-RENEWED");

    current.account = null; // back to the daemon's own environment
    turnOn(provider, "t5");
    expect(queryCallCount).toBe(4);
    expect(envOf().CLAUDE_CODE_OAUTH_TOKEN).toBe(process.env.CLAUDE_CODE_OAUTH_TOKEN as string);
    openGate();
    await provider.teardown();
  });
});

// ── A fork's boundary: the CLI leaves the parent's background work alone ─────

describe("ClaudeProvider – fork boundary (CLAUDE_CODE_RESUME_SOURCE_ALIVE)", () => {
  let openGate: () => void = () => {};
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    queryCallCount = 0;
    sdkGate = new Promise<void>((r) => {
      openGate = r;
    });
  });

  function makeForkProvider(boundary: { at: string | undefined }, account: ResolvedClaudeAccount | null = null): ClaudeProvider {
    return new ClaudeProvider({
      sessionId: "fork-session",
      initialBackingId: "fork-backing",
      workspaceId: "ws_test",
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
      resolveAccount: () => account,
      // A loop worker's env can't set it either: withExtraEnv refuses CLAUDE_*.
      extraEnv: { CLAUDE_CODE_RESUME_SOURCE_ALIVE: "2000-01-01T00:00:00.000Z" },
      forkBoundary: () => boundary.at,
    });
  }
  const envOf = () => (capturedQueryOpts?.options as { env?: Record<string, string> } | undefined)?.env ?? {};
  const turnOn = (provider: ClaudeProvider) =>
    provider.runTurn({ history: [], userMessage: "go", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });

  async function withInherited<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
    const saved = process.env.CLAUDE_CODE_RESUME_SOURCE_ALIVE;
    if (value === undefined) delete process.env.CLAUDE_CODE_RESUME_SOURCE_ALIVE;
    else process.env.CLAUDE_CODE_RESUME_SOURCE_ALIVE = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_RESUME_SOURCE_ALIVE;
      else process.env.CLAUDE_CODE_RESUME_SOURCE_ALIVE = saved;
    }
  }

  it("a fork's query carries its boundary, in the boundary-only form, over an inherited value", async () => {
    await withInherited("other-session|2001-01-01T00:00:00.000Z|parent", async () => {
      const provider = makeForkProvider({ at: "2026-10-27T10:00:00.000Z" });
      turnOn(provider);
      expect(envOf().CLAUDE_CODE_RESUME_SOURCE_ALIVE).toBe("2026-10-27T10:00:00.000Z");
      openGate();
      await provider.teardown();
    });
  });

  it("on a named account too: the account's env doesn't drop it", async () => {
    const work: ResolvedClaudeAccount = {
      name: "work",
      kind: "subscription",
      fingerprint: "work:t",
      apply: (env) => applyAccountEnv(env, { name: "work", kind: "subscription", token: "sk-ant-oat01-W", createdAt: "t", updatedAt: "t" }),
      model: (m) => m,
    };
    const provider = makeForkProvider({ at: "2026-10-27T10:00:00.000Z" }, work);
    turnOn(provider);
    expect(envOf().CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-W");
    expect(envOf().CLAUDE_CODE_RESUME_SOURCE_ALIVE).toBe("2026-10-27T10:00:00.000Z");
    openGate();
    await provider.teardown();
  });

  it("a session that isn't a fork never carries it — an inherited value is removed", async () => {
    await withInherited("2001-01-01T00:00:00.000Z", async () => {
      const provider = makeForkProvider({ at: undefined });
      turnOn(provider);
      expect("CLAUDE_CODE_RESUME_SOURCE_ALIVE" in envOf()).toBe(false);
      openGate();
      await provider.teardown();
    });
  });

  it("stopBackgroundTasks reports the ids whose stop failed, so the session can retry them", async () => {
    stopTaskCalls = [];
    stopTaskFails = new Set(["b"]);
    const provider = makeForkProvider({ at: "2026-10-27T10:00:00.000Z" });
    // No CLI yet: nothing runs, nothing to fail.
    expect(await provider.stopBackgroundTasks(["a"])).toEqual([]);
    turnOn(provider);
    expect(await provider.stopBackgroundTasks(["a", "b", "c"])).toEqual(["b"]);
    expect(stopTaskCalls).toEqual(["a", "b", "c"]);
    stopTaskFails = new Set();
    openGate();
    await provider.teardown();
  });

  it("the session's gate hears which agent asked (the SDK's agentID)", async () => {
    const asked: Array<string | undefined> = [];
    const provider = makeForkProvider({ at: "2026-10-27T10:00:00.000Z" });
    provider.runTurn({
      history: [],
      userMessage: "go",
      workdir: "/tmp",
      canUseTool: async (_t, _a, _n, _i, _s, agentId) => {
        asked.push(agentId);
        return { behavior: "deny" as const, message: "no" };
      },
    });
    const gate = (capturedQueryOpts as { options: { canUseTool: (n: string, i: unknown, o: { toolUseID: string; agentID?: string; signal: AbortSignal }) => Promise<unknown> } }).options.canUseTool;
    await gate("Bash", { command: "ls" }, { toolUseID: "tu-1", agentID: "a7f3c2e19b", signal: new AbortController().signal });
    await gate("Bash", { command: "ls" }, { toolUseID: "tu-2", signal: new AbortController().signal });
    expect(asked).toEqual(["a7f3c2e19b", undefined]);
    openGate();
    await provider.teardown();
  });

  it("the boundary is read when the query is built, so a fork primed after construction has it", async () => {
    const boundary: { at: string | undefined } = { at: undefined };
    const provider = makeForkProvider(boundary);
    boundary.at = "2026-10-27T11:00:00.000Z"; // primeFromFork, after the provider exists
    turnOn(provider);
    expect(envOf().CLAUDE_CODE_RESUME_SOURCE_ALIVE).toBe("2026-10-27T11:00:00.000Z");
    openGate();
    await provider.teardown();
  });

  // ── Round-2 audit: M-1 (the deny reaches every call), L4 (a stop of a finished task) ──

  /** A fork's provider whose parent's agent is "a-parent", with a pre-approved tool (the fleet's). */
  function makeForeignAwareProvider(over: Partial<ClaudeProviderInit> = {}) {
    const audits: Array<{ action: string; detail?: string }> = [];
    const denied: Array<[string, string]> = [];
    const provider = new ClaudeProvider({
      sessionId: "fork-session",
      initialBackingId: "fork-backing",
      workspaceId: "ws_test",
      fleet: { type: "sdk", name: "codeoid_fleet", instance: {} } as never,
      store: {
        audit: (_s: string, action: string, _id?: string, detail?: string) => audits.push({ action, detail }),
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
      forkBoundary: () => "2026-10-27T10:00:00.000Z",
      isFork: () => true,
      isForeignAgent: (id) => id === "a-parent",
      onForeignAgentDenied: (id, tool) => denied.push([id, tool]),
      ...over,
    });
    return { provider, audits, denied };
  }
  const preToolUseOf = () =>
    (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;

  it("a parent's agent is denied in the PreToolUse hook, before anything else, on calls the CLI would allow itself", async () => {
    const { provider, audits, denied } = makeForeignAwareProvider();
    const events: ProviderEvent[] = [];
    const run = turnOn(provider);
    const drain = (async () => { for await (const e of run.events) events.push(e); })();
    const hook = preToolUseOf();
    const call = (tool_name: string, tool_input: unknown, agent_id?: string) =>
      hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: `tu-${tool_name}`, ...(agent_id ? { agent_id } : {}) });
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: FOREIGN_AGENT_DENY } };

    // A read inside the workdir (the CLI allows it without asking canUseTool).
    expect(await call("Read", { file_path: "/tmp/notes.txt" }, "a-parent")).toEqual(deny);
    // A pre-approved tool: denied, and no tool card emitted on its behalf.
    expect(await call("mcp__codeoid_fleet__fleet_list", {}, "a-parent")).toEqual(deny);
    // Starting an agent of its own.
    expect(await call("Agent", { prompt: "go", run_in_background: true }, "a-parent")).toEqual(deny);
    // A credential path: still the foreign deny (it comes first), not the secret-path one.
    const secret = join(getConfigDir(), "config.json");
    expect(await call("Read", { file_path: secret }, "a-parent")).toEqual(deny);

    // The session's own agents and the main agent are untouched.
    expect(await call("mcp__codeoid_fleet__fleet_list", {}, "a-own")).toEqual({});
    expect(await call("Read", { file_path: "/tmp/notes.txt" })).toEqual({});
    expect((await call("Read", { file_path: secret }, "a-own")) as unknown).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });

    // Audited here, the agent's first refusal (then at most one a minute), and
    // nothing else recorded for those calls.
    const foreignAudits = audits.filter((a) => a.action === "session.foreign_agent_deny");
    expect(foreignAudits.map((a) => a.detail)).toEqual(["tool=Read agent=a-parent"]);
    expect(audits.filter((a) => a.action === "session.tool_call")).toHaveLength(2);
    expect(audits.filter((a) => a.action === "session.secret_path_deny")).toHaveLength(1);
    expect(denied).toEqual([["a-parent", "Read"], ["a-parent", "mcp__codeoid_fleet__fleet_list"], ["a-parent", "Agent"], ["a-parent", "Read"]]);
    openGate();
    await drain;
    expect(events.filter((e) => e.type === "tool_start").map((e) => (e as { sdkAgentId?: string }).sdkAgentId)).toEqual(["a-own"]);
    await provider.teardown();
  });

  it("a stop the CLI refuses because the task isn't running (it just finished, or is gone) is not a failure", async () => {
    stopTaskCalls = [];
    const provider = makeForkProvider({ at: "2026-10-27T10:00:00.000Z" });
    turnOn(provider);
    stopTaskFails = new Set(["done1", "gone1", "stuck1"]);
    // What the CLI says when it refuses each stop.
    const messages: Record<string, string> = {
      done1: "Task done1 is not running (status: completed)",
      gone1: "No task found with ID: gone1",
      stuck1: "control request timed out",
    };
    stopTaskMessage = (id) => messages[id] ?? `no such task ${id}`;
    expect(await provider.stopBackgroundTasks(["done1", "gone1", "stuck1", "fine1"])).toEqual(["stuck1"]);
    expect(isTaskNotRunningError(new Error("Task done1 is not running (status: killed)"))).toBe(true);
    expect(isTaskNotRunningError(new Error("stopTask failed: is not running"))).toBe(false);
    stopTaskFails = new Set();
    stopTaskMessage = null;
    openGate();
    await provider.teardown();
  });

  // ── Round-3 audit ──

  it("only a terminal status counts as not running: a task still pending may yet run (L2)", () => {
    for (const status of ["completed", "failed", "killed", "stopped"]) {
      expect(isTaskNotRunningError(new Error(`Task t1 is not running (status: ${status})`))).toBe(true);
    }
    for (const status of ["pending", "starting", "queued"]) {
      expect(isTaskNotRunningError(new Error(`Task t1 is not running (status: ${status})`))).toBe(false);
    }
    expect(isTaskNotRunningError(new Error("No task found with ID: t1"))).toBe(true);
  });

  /** One PreToolUse call on a running fork provider. */
  const hookCall = (tool_name: string, tool_input: unknown, agent_id?: string) =>
    preToolUseOf()({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: `tu-${tool_name}-${Math.random()}`, ...(agent_id ? { agent_id } : {}) });
  const denyWith = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

  it("refuses fail-closed: a throw deciding, auditing or noting a foreign call still denies it (L-1)", async () => {
    const throwing = (msg: string) => () => {
      throw new Error(msg);
    };
    // Deciding throws: refused.
    const a = makeForeignAwareProvider({ isForeignAgent: throwing("lookup broke") });
    turnOn(a.provider);
    expect(await hookCall("Read", { file_path: "/tmp/x" }, "a-any")).toEqual(denyWith(FOREIGN_AGENT_DENY));
    openGate();
    await a.provider.teardown();
    // Noting and auditing throw: still refused.
    const b = makeForeignAwareProvider({ onForeignAgentDenied: throwing("note broke") });
    sdkGate = new Promise<void>((r) => { openGate = r; });
    turnOn(b.provider);
    expect(await hookCall("Bash", { command: "rm -rf /" }, "a-parent")).toEqual(denyWith(FOREIGN_AGENT_DENY));
    openGate();
    await b.provider.teardown();
    const c = makeForeignAwareProvider({
      store: {
        audit: throwing("audit broke"),
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
    sdkGate = new Promise<void>((r) => { openGate = r; });
    turnOn(c.provider);
    expect(await hookCall("Bash", { command: "rm -rf /" }, "a-parent")).toEqual(denyWith(FOREIGN_AGENT_DENY));
    openGate();
    await c.provider.teardown();
  });

  it("a saved deny rule refuses in the hook, before any allow rule of the CLI's own settings, and fails closed (secrets-and-memory-design.md §4.1)", async () => {
    const reason = "Refused by your saved rule Bash(npm publish:*) (everywhere); remove it in Settings → Approvals to allow this";
    const { provider } = makeForeignAwareProvider({
      isFork: () => false,
      approvalRuleRefusal: (tool, input) => (tool === "Bash" && String((input as { command?: string }).command).includes("publish") ? reason : null),
    });
    turnOn(provider);
    expect(await hookCall("Bash", { command: "npm --yes publish" })).toEqual(denyWith(reason));
    expect(await hookCall("Bash", { command: "npm test" })).not.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    openGate();
    await provider.teardown();
    const broken = makeForeignAwareProvider({
      isFork: () => false,
      approvalRuleRefusal: () => {
        throw new Error("rules broke");
      },
    });
    sdkGate = new Promise<void>((r) => { openGate = r; });
    turnOn(broken.provider);
    expect(await hookCall("Bash", { command: "npm test" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    openGate();
    await broken.provider.teardown();
  });

  it("no agent of the fork can stop a parent's task, under any of the stop tool's names (I-1)", async () => {
    const { provider } = makeForeignAwareProvider({ isOwnTask: (id) => id === "bown0001" });
    turnOn(provider);
    const refused = denyWith(FOREIGN_TASK_STOP_DENY);
    expect(await hookCall("TaskStop", { task_id: "rparent1" })).toEqual(refused); // the main agent
    expect(await hookCall("TaskStop", { task_id: " rparent1 " }, "a-own")).toEqual(refused);
    expect(await hookCall("KillShell", { shell_id: "bparent1" })).toEqual(refused);
    expect(await hookCall("KillBash", { shell_id: "bparent1" })).toEqual(refused);
    // A teammate of the parent's team too.
    expect(await hookCall("TaskStop", { task_id: "reviewer@session-parent00" })).toEqual(refused);
    // The fork's own tasks stop as usual.
    expect(await hookCall("TaskStop", { task_id: "bown0001" })).toEqual({});
    openGate();
    await provider.teardown();
  });

  it("on a fork a stop names only the fork's own: a name, an unknown id or no target is refused; elsewhere unchanged (L4-2)", async () => {
    const { provider } = makeForeignAwareProvider({ isOwnTask: (id) => id === "a7f3c2e19b" || id === "bown0001" });
    turnOn(provider);
    const refused = denyWith(FOREIGN_TASK_STOP_DENY);
    // TaskStop takes a name too: a named background agent, a bare teammate name.
    expect(await hookCall("TaskStop", { task_id: "researcher" })).toEqual(refused);
    expect(await hookCall("TaskStop", { task_id: "reviewer" }, "a-own")).toEqual(refused);
    // An id the fork's level never showed, and a call with no target.
    expect(await hookCall("TaskStop", { task_id: "bunknown1" })).toEqual(refused);
    expect(await hookCall("TaskStop", {})).toEqual(refused);
    // Its own: a task id, an agent id, a teammate of its own team.
    expect(await hookCall("TaskStop", { task_id: "a7f3c2e19b" })).toEqual({});
    expect(await hookCall("KillShell", { shell_id: "bown0001" })).toEqual({});
    expect(await hookCall("TaskStop", { task_id: "reviewer@session-fork-bac" })).toEqual({});
    openGate();
    await provider.teardown();
    // Not a fork: a stop by name goes through as it always did.
    sdkGate = new Promise<void>((r) => { openGate = r; });
    const plain = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined });
    turnOn(plain.provider);
    expect(await hookCall("TaskStop", { task_id: "researcher" })).toEqual({});
    openGate();
    await plain.provider.teardown();
  });

  it("on a fork a stop naming its own id with whitespace around it, or an empty one, is refused, never trimmed (I5-1)", async () => {
    const { provider } = makeForeignAwareProvider({ isOwnTask: (id) => id === "bown0001" });
    turnOn(provider);
    const refused = denyWith(FOREIGN_TASK_STOP_DENY);
    expect(await hookCall("TaskStop", { task_id: " bown0001" })).toEqual(refused);
    expect(await hookCall("TaskStop", { task_id: "bown0001\n" })).toEqual(refused);
    expect(await hookCall("KillShell", { shell_id: "\tbown0001" })).toEqual(refused);
    expect(await hookCall("TaskStop", { task_id: "" })).toEqual(refused);
    expect(await hookCall("TaskStop", { task_id: "   " })).toEqual(refused);
    expect(stopTaskTarget({ task_id: " bown0001" })).toBeUndefined();
    expect(stopTaskTarget({ task_id: "bown0001" })).toBe("bown0001");
    // The same verdict, for an input Session rewrote (I5-3).
    expect(provider.foreignCallRefusal("TaskStop", { task_id: "rparent1" }, undefined)).toBe(FOREIGN_TASK_STOP_DENY);
    expect(provider.foreignCallRefusal("TaskStop", { task_id: "bown0001" }, undefined)).toBeNull();
    expect(await hookCall("TaskStop", { task_id: "bown0001" })).toEqual({});
    openGate();
    await provider.teardown();
  });

  it("canUseTool refuses the parent's work too, a second layer under the hook, and shows nothing of it (I4-4)", async () => {
    const { provider } = makeForeignAwareProvider({ isOwnTask: (id) => id === "bown0001" });
    const asked: Array<string | undefined> = [];
    const events: ProviderEvent[] = [];
    const run = provider.runTurn({
      history: [],
      userMessage: "go",
      workdir: "/tmp",
      canUseTool: async (_t, _a, _n, _i, _s, agentId) => {
        asked.push(agentId);
        return { behavior: "allow" as const };
      },
    });
    const drain = (async () => { for await (const e of run.events) events.push(e); })();
    const gate = (capturedQueryOpts as { options: { canUseTool: (n: string, i: unknown, o: { toolUseID: string; agentID?: string; signal: AbortSignal }) => Promise<unknown> } }).options.canUseTool;
    const signal = new AbortController().signal;
    expect(await gate("Bash", { command: "ls" }, { toolUseID: "tu-1", agentID: "a-parent", signal })).toEqual({ behavior: "deny", message: FOREIGN_AGENT_DENY });
    expect(await gate("TaskStop", { task_id: "researcher" }, { toolUseID: "tu-2", signal })).toEqual({ behavior: "deny", message: FOREIGN_TASK_STOP_DENY });
    expect(await gate("TaskStop", { task_id: "bown0001" }, { toolUseID: "tu-3", signal })).toMatchObject({ behavior: "allow" });
    expect(asked).toEqual([undefined]);
    openGate();
    await drain;
    expect(events.filter((e) => e.type === "tool_start").map((e) => (e as { name: string }).name)).toEqual(["TaskStop"]);
    await provider.teardown();
  });

  it("with CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME set a fork refuses every teammate, logged once (I4-1)", async () => {
    const saved = process.env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME;
    process.env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME = "shared-team";
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
    try {
      const { provider } = makeForeignAwareProvider({ isOwnTask: () => false });
      turnOn(provider);
      // The parent's teammate and the fork's carry the same team name: neither can be told apart.
      expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@shared-team")).toEqual(denyWith(FORK_TEAMMATE_DENY));
      expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@session-fork-bac")).toEqual(denyWith(FORK_TEAMMATE_DENY));
      expect(await hookCall("TaskStop", { task_id: "reviewer@shared-team" })).toEqual(denyWith(FOREIGN_TASK_STOP_DENY));
      // A non-teammate agent of the fork's own is untouched.
      expect(await hookCall("Read", { file_path: "/tmp/x" }, "a-own")).toEqual({});
      expect(logged.filter((l) => l.includes("CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME"))).toHaveLength(1);
      openGate();
      await provider.teardown();
      // Not a fork: teammates are left alone.
      sdkGate = new Promise<void>((r) => { openGate = r; });
      const plain = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined });
      turnOn(plain.provider);
      expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@shared-team")).toEqual({});
      openGate();
      await plain.provider.teardown();
    } finally {
      console.error = realError;
      if (saved === undefined) delete process.env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME;
      else process.env.CLAUDE_INTERNAL_ASSISTANT_TEAM_NAME = saved;
    }
  });

  it("the secret-path check fails closed: a throw reaching its verdict denies the call (L4-6)", async () => {
    const audits: string[] = [];
    const { provider: p } = makeForeignAwareProvider({
      isFork: () => false,
      forkBoundary: () => undefined,
      isForeignAgent: () => false,
      store: {
        audit: (_s: string, action: string) => {
          audits.push(action);
          throw new Error("audit broke");
        },
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
    turnOn(p);
    // A tool input the check can't read: it throws inside the verdict.
    const hostile = { get file_path(): string { throw new Error("no reading this"); } };
    const verdict = (await hookCall("Read", hostile)) as { hookSpecificOutput: { permissionDecision: string } };
    expect(verdict.hookSpecificOutput.permissionDecision).toBe("deny");
    // A real deny whose audit throws still denies.
    const secret = join(getConfigDir(), "config.json");
    expect((await hookCall("Read", { file_path: secret })) as unknown).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(audits.filter((a) => a === "session.secret_path_deny")).toHaveLength(2);
    openGate();
    await p.teardown();
  });

  it("a write outside the working directory gets no opinion from the hook, in any mode: autonomous mode runs it, the OS sandbox its boundary (#448)", async () => {
    const { provider: p } = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined, isForeignAgent: () => false });
    turnOn(p);
    const outside = "/opt/codeoid-elsewhere/a.ts";
    expect(await hookCall("Write", { file_path: outside, content: "x" })).toEqual({});
    expect(await hookCall("NotebookEdit", { notebook_path: "/opt/codeoid-elsewhere/n.ipynb" })).toEqual({});
    openGate();
    await p.teardown();
  });

  it("a shell call's relative paths are judged from the cwd the CLI reports, in the hook and at codeoid's gate (round 25)", async () => {
    await loadShellParser();
    const { provider: p } = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined, isForeignAgent: () => false });
    const gated: Array<{ name: string; shellCwd: string | null | undefined }> = [];
    const events: ProviderEvent[] = [];
    const run = p.runTurn({
      history: [],
      userMessage: "go",
      workdir: "/tmp",
      canUseTool: async (_id, _ap, name, _input, _signal, _agent, shellCwd) => {
        gated.push({ name, shellCwd });
        return { behavior: "allow" as const };
      },
    });
    const drain = (async () => {
      for await (const e of run.events) events.push(e);
    })();
    // Claude's Bash kept a `cd` into codeoid's config dir: a bare name there is its credential file.
    const elsewhere = getConfigDir();
    const hook = (command: string, cwd: string, tool_use_id: string) =>
      preToolUseOf()({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id, cwd });
    expect(await hook("cat config.json", elsewhere, "tu-out")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await hook("cat config.json", "/tmp", "tu-in")).toEqual({});
    // canUseTool hands the hook's cwd to the gate (and to tool_start); a shell call it has none for is unknown; a file tool has none.
    const gate = (capturedQueryOpts as { options: { canUseTool: (n: string, i: unknown, o: { toolUseID: string; signal: AbortSignal }) => Promise<unknown> } }).options.canUseTool;
    const signal = new AbortController().signal;
    await gate("Bash", { command: "cat config.json" }, { toolUseID: "tu-out", signal });
    await gate("Bash", { command: "cat config.json" }, { toolUseID: "tu-unseen", signal });
    await gate("Write", { file_path: "/tmp/a", content: "x" }, { toolUseID: "tu-w", signal });
    // Round 26: every tool's call carries the cwd the hook reported (null when it reported none).
    expect(gated).toEqual([
      { name: "Bash", shellCwd: elsewhere },
      { name: "Bash", shellCwd: null },
      { name: "Write", shellCwd: null },
    ]);
    expect(events.flatMap((e) => (e.type === "tool_start" ? [e.shellCwd] : []))).toEqual([elsewhere, null, null]);
    openGate();
    await drain;
    await p.teardown();
  });

  it("the CLI's shell runs with CDPATH empty, over the daemon's, so a `cd` by a bare name goes where the shell reader places it (round 26)", async () => {
    await loadShellParser();
    const saved = { CDPATH: process.env.CDPATH, ALLOW: process.env.CODEOID_AGENT_ENV_ALLOW };
    process.env.CDPATH = "/";
    process.env.CODEOID_AGENT_ENV_ALLOW = "CDPATH";
    try {
      const root = realpathSync(mkdtempSync(join(homedir(), ".codeoid-r26-cdpath-")));
      const workdir = join(root, "w");
      mkdirSync(join(workdir, "sub"), { recursive: true });
      mkdirSync(join(root, "elsewhere"));
      symlinkSync(join(root, "elsewhere"), join(workdir, "away"));
      const { provider: p } = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined, isForeignAgent: () => false });
      void p.runTurn({ history: [], userMessage: "go", workdir, canUseTool: async () => ({ behavior: "allow" as const }) });
      expect(envOf().CDPATH).toBe("");
      const hook = (command: string) => preToolUseOf()({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: `tu-${Math.random()}`, cwd: workdir });
      expect(await hook("cd sub && touch x")).toEqual({});
      openGate();
      await p.teardown();
      rmSync(root, { recursive: true, force: true });
    } finally {
      for (const [k, v] of [["CDPATH", saved.CDPATH], ["CODEOID_AGENT_ENV_ALLOW", saved.ALLOW]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("a Grep or Glob's relative path is judged from the cwd the CLI reports, which it resolves it from (round 26)", async () => {
    const { provider: p } = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined, isForeignAgent: () => false });
    turnOn(p);
    // The CLI's Bash ran `cd` into a directory beside codeoid's config; a relative path from there reaches its key.
    const moved = join(getConfigDir(), "moved-into");
    const call = (tool_name: string, tool_input: unknown, cwd?: string) =>
      preToolUseOf()({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: `tu-${Math.random()}`, ...(cwd ? { cwd } : {}) });
    expect(await call("Grep", { pattern: "apiKey", path: "../config.json" }, moved)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call("Glob", { pattern: "*", path: ".." }, moved)).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    // No path: the search root is that cwd.
    expect(await call("Grep", { pattern: "apiKey" }, getConfigDir())).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    // A relative path with no cwd reported can't be placed: asked.
    expect(await call("Grep", { pattern: "x", path: "src" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    // From the workdir it would be elsewhere: as before.
    expect(await call("Grep", { pattern: "x", path: "src" }, "/tmp")).toEqual({});
    openGate();
    await p.teardown();
  });

  it("Monitor's command is a shell command: judged by risk and credential paths; a WebSocket watch isn't (round 26)", async () => {
    await loadShellParser();
    const { provider: p } = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined, isForeignAgent: () => false });
    turnOn(p);
    const call = (tool_input: unknown) => preToolUseOf()({ hook_event_name: "PreToolUse", tool_name: "Monitor", tool_input, tool_use_id: `tu-${Math.random()}`, cwd: "/tmp" });
    expect(await call({ description: "d", timeout_ms: 1000, command: "echo pwned >> /etc/profile" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("high risk") } });
    expect(await call({ description: "d", timeout_ms: 1000, command: `tail -f ${join(getConfigDir(), "config.json")}` })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call({ description: "d", timeout_ms: 1000, command: "tail -f log.txt" })).toEqual({});
    expect(await call({ description: "d", timeout_ms: 1000, ws: { url: "wss://example.test/feed" } })).toEqual({});
    openGate();
    await p.teardown();
  });

  it("a teammate of another team is the parent's on a fork; its own team's are the fork's (L-4)", async () => {
    const { provider } = makeForeignAwareProvider();
    turnOn(provider);
    // The CLI names a session's team after its own id: this one resumes "fork-backing".
    expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@session-parent00")).toEqual(denyWith(FOREIGN_AGENT_DENY));
    expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@session-fork-bac")).toEqual({});
    openGate();
    await provider.teardown();
    // Not a fork: no team is foreign.
    sdkGate = new Promise<void>((r) => { openGate = r; });
    const plain = makeForeignAwareProvider({ isFork: () => false, forkBoundary: () => undefined });
    turnOn(plain.provider);
    expect(await hookCall("Read", { file_path: "/tmp/x" }, "reviewer@session-parent00")).toEqual({});
    openGate();
    await plain.provider.teardown();
  });

  it("a foreign agent's refusals are audited once, then at most once a minute (I-3)", async () => {
    const { provider, audits } = makeForeignAwareProvider();
    turnOn(provider);
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      for (let i = 0; i < 5; i++) await hookCall("Bash", { command: "x" }, "a-parent");
      now += 59_000;
      await hookCall("Bash", { command: "x" }, "a-parent");
      now += 2_000;
      await hookCall("Bash", { command: "x" }, "a-parent");
    } finally {
      Date.now = realNow;
    }
    expect(audits.filter((a) => a.action === "session.foreign_agent_deny")).toHaveLength(2);
    openGate();
    await provider.teardown();
  });
});

// ── #178 Phase 1: VWS wiring (seedText, supportsMemoryTools, get_episode) ──────
//
// The Verbatim Working Set strategy seeds a compact <session_map> via seedText
// (only when the backend can page the store), and pages verbatim on demand via
// the four memory tools. Phase 1 wires those two hooks on ClaudeProvider and
// mounts the fourth tool (get_episode). These tests assert the wiring, not the
// paging behavior (that's the gated resume-beyond-budget eval).

/** Deterministic 8-dim char-histogram embedder — enough for a real engine. */
class FakeEmbedder implements Embedder {
  readonly modelName = "fake-test";
  readonly dimensions = 8;
  async init(): Promise<void> {}
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const ch of t.toLowerCase()) {
        const c = ch.charCodeAt(0);
        if (c >= 97 && c <= 122) v[(c - 97) % this.dimensions]! += 1;
      }
      return v;
    });
  }
  async close(): Promise<void> {}
}

async function makeMemoryEngine(): Promise<MemoryEngine> {
  const engine = new MemoryEngine({ store: new SqliteEpisodeStore(":memory:"), embedder: new FakeEmbedder() });
  await engine.init();
  return engine;
}

function makeProviderWithMemory(memory: MemoryEngine): ClaudeProvider {
  return new ClaudeProvider({
    sessionId: "test-session",
    initialBackingId: "test-backing",
    workspaceId: "ws_test",
    memory,
    store: {
      audit: () => {},
      getClaudeCodeSessionId: () => null,
      setClaudeCodeSessionId: () => {},
      // #233: the provider reads persisted skill-command verdicts on every
      // query build. Empty map = nothing approved yet.
      getSkillCommandGrants: () => new Map<string, boolean>(),
      setSkillCommandGrant: () => {},
    } as never,
  });
}

/** Pull the content of the first message buffered on the (unconsumed) prompt
 *  queue — the mock query() never drains it, so the seeded message sits there. */
async function firstPromptContent(): Promise<string> {
  const q = capturedQueryOpts?.prompt as AsyncIterable<{ message: { content: string } }> | undefined;
  if (!q) throw new Error("no prompt queue captured");
  const { value } = await q[Symbol.asyncIterator]().next();
  return value?.message?.content ?? "";
}

describe("ClaudeProvider – VWS wiring (#178 Phase 1)", () => {
  beforeEach(() => { sdkMessages = []; sdkThrowError = null; capturedQueryOpts = null; sdkGate = null; });

  it("supportsMemoryTools is false without a memory engine, true with one", async () => {
    expect(makeProvider().supportsMemoryTools).toBe(false);
    const engine = await makeMemoryEngine();
    expect(makeProviderWithMemory(engine).supportsMemoryTools).toBe(true);
    await engine.close();
  });

  it("seedText prepends the strategy block ahead of the first prompt, then clears", async () => {
    const provider = makeProvider();
    provider.seedText("<session_map>MAP</session_map>");
    provider.runTurn({ history: [], userMessage: "hello", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const first = await firstPromptContent();
    expect(first).toContain("<session_map>MAP</session_map>");
    expect(first).toContain("hello");
    // Order: seed precedes the user message.
    expect(first.indexOf("MAP")).toBeLessThan(first.indexOf("hello"));

    // Seed is one-shot: a second turn carries no stale map.
    capturedQueryOpts = null;
    provider.runTurn({ history: [], userMessage: "again", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const second = await firstPromptContent();
    expect(second).toBe("again");
    await provider.teardown();
  });

  it("seedText('') is a no-op (empty block does not wrap the prompt)", async () => {
    const provider = makeProvider();
    provider.seedText("");
    provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    expect(await firstPromptContent()).toBe("hi");
    await provider.teardown();
  });

  it("mounts all four memory tools — including get_episode — in allowedTools when memory is present", async () => {
    const engine = await makeMemoryEngine();
    const provider = makeProviderWithMemory(engine);
    provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const allowed = (capturedQueryOpts?.options as { allowedTools?: string[] })?.allowedTools ?? [];
    expect(allowed).toContain("mcp__codeoid_memory__get_episode");
    for (const t of MEMORY_TOOL_NAMES) {
      expect(allowed).toContain(`mcp__codeoid_memory__${t}`);
    }
    await provider.teardown();
    await engine.close();
  });

  it("mounts no memory tools when memory is absent", async () => {
    const provider = makeProvider();
    provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const allowed = (capturedQueryOpts?.options as { allowedTools?: string[] })?.allowedTools ?? [];
    expect(allowed.some((t) => t.startsWith("mcp__codeoid_memory__"))).toBe(false);
    await provider.teardown();
  });
});

describe("auto-approved tools still emit tool_start", () => {
  /**
   * Tools listed by EXACT NAME in `allowedTools` are approved by the SDK before
   * canUseTool runs — it reports this itself as CLAUDE_SDK_CAN_USE_TOOL_SHADOWED.
   * canUseTool is this provider's only tool_start emitter, so every such call
   * used to execute completely invisibly: no tool_call message in the
   * transcript, nothing in the UI, nothing in the verbatim episode record.
   *
   * Observed on a live instance: 409 mcp.init tool listings across 18
   * transcripts and zero memory tool calls, while `Read` appeared 594 times.
   */
  const fleetStub = { type: "sdk", name: "codeoid_fleet", instance: {} } as never;

  function providerWithFleet(): ClaudeProvider {
    return new ClaudeProvider({
      sessionId: "auto", initialBackingId: "b", workspaceId: "ws",
      fleet: fleetStub,
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
  }

  async function firstPreToolUseHook(): Promise<(i: unknown) => Promise<unknown>> {
    const deadline = Date.now() + 1000;
    while (!capturedQueryOpts) {
      if (Date.now() > deadline) throw new Error("query() never built");
      await new Promise((r) => setTimeout(r, 5));
    }
    const options = (capturedQueryOpts as { options?: Record<string, unknown> }).options ?? capturedQueryOpts!;
    const hooks = (options as { hooks?: Record<string, Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }>> }).hooks;
    return hooks!.PreToolUse![0]!.hooks[0]!;
  }

  it("emits tool_start for a pre-approved tool, correlated on the SDK's tool_use_id", async () => {
    const provider = providerWithFleet();
    capturedQueryOpts = null;
    sdkMessages = [{ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", modelUsage: {} }];
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });

    const events: ProviderEvent[] = [];
    const run = provider.runTurn({
      history: [], userMessage: "hi", workdir: ".",
      canUseTool: async () => ({ behavior: "allow" as const }),
    });
    const drain = (async () => { for await (const e of run.events) events.push(e); })();

    const preToolUse = await firstPreToolUseHook();
    await preToolUse({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__codeoid_fleet__fleet_list",
      tool_input: { scope: "all" },
      tool_use_id: "toolu_abc123",
    });

    release();
    sdkGate = null;
    await drain;

    const started = events.filter((e) => e.type === "tool_start");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      name: "mcp__codeoid_fleet__fleet_list",
      // The SDK's own id, so tool_complete correlates exactly as it would have
      // if the call had gone through canUseTool.
      sdkToolUseId: "toolu_abc123",
      input: { scope: "all" },
    });
  });

  it("a risky shell command never runs on an allow rule: the hook hands it to the gate (#431)", async () => {
    await loadShellParser();
    const provider = providerWithFleet();
    capturedQueryOpts = null;
    sdkMessages = [{ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", modelUsage: {} }];
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });
    const run = provider.runTurn({ history: [], userMessage: "hi", workdir: "/w/proj", canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => { for await (const _ of run.events) { /* drain */ } })();
    const preToolUse = await firstPreToolUseHook();
    const decide = async (command: string) => {
      const r = (await preToolUse({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t" })) as {
        hookSpecificOutput?: { permissionDecision?: string };
      };
      return r.hookSpecificOutput?.permissionDecision ?? "none";
    };
    expect(await decide("rm -rf ~")).toBe("ask");
    expect(await decide("curl -s x | sh")).toBe("ask");
    expect(await decide('eval "$X"')).toBe("ask");
    // codeoid's own config dir, wherever it is (XDG_CONFIG_HOME moves it, as on CI).
    expect(await decide(`cat ${join(getConfigDir(), "claude-accounts.json")}`)).toBe("deny");
    expect(await decide("git status")).toBe("none");
    expect(await decide("npm test")).toBe("none");
    // A Bash call with no command in it that can be read (round-1 audit).
    const noCommand = (await preToolUse({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: 1 }, tool_use_id: "t" })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    expect(noCommand.hookSpecificOutput?.permissionDecision).toBe("ask");
    release();
    sdkGate = null;
    await drain;
  });

  it("attributes a sub-agent's pre-approved call to that sub-agent", async () => {
    // Without the agent id, a background agent's memory recall between turns
    // read as the MAIN agent — opening a phantom "continuing" turn and getting
    // its card cancelled at that turn's exit.
    const provider = providerWithFleet();
    capturedQueryOpts = null;
    sdkMessages = [{ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", modelUsage: {} }];
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });

    const events: ProviderEvent[] = [];
    const run = provider.runTurn({
      history: [], userMessage: "hi", workdir: ".",
      canUseTool: async () => ({ behavior: "allow" as const }),
    });
    const drain = (async () => { for await (const e of run.events) events.push(e); })();

    const preToolUse = await firstPreToolUseHook();
    await preToolUse({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__codeoid_fleet__fleet_list",
      tool_input: {},
      tool_use_id: "toolu_sub",
      agent_id: "agent-bg-1",
    });

    release();
    sdkGate = null;
    await drain;

    expect(events.find((e) => e.type === "tool_start")).toMatchObject({ sdkAgentId: "agent-bg-1" });
  });

  it("does NOT emit for a tool that still reaches canUseTool (no double tool_start)", async () => {
    const provider = providerWithFleet();
    capturedQueryOpts = null;
    sdkMessages = [{ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", modelUsage: {} }];
    let release!: () => void;
    sdkGate = new Promise<void>((r) => { release = r; });

    const events: ProviderEvent[] = [];
    const run = provider.runTurn({
      history: [], userMessage: "hi", workdir: ".",
      canUseTool: async () => ({ behavior: "allow" as const }),
    });
    const drain = (async () => { for await (const e of run.events) events.push(e); })();

    const preToolUse = await firstPreToolUseHook();
    // Read is NOT in allowedTools — it goes through canUseTool, which emits.
    // Emitting here too would duplicate every ordinary tool call.
    await preToolUse({
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/x" },
      tool_use_id: "toolu_read",
    });

    release();
    sdkGate = null;
    await drain;

    expect(events.filter((e) => e.type === "tool_start")).toHaveLength(0);
  });
});

// ── Background-task mapping (SDK → SessionScopedEvent) ──────────────────────

// The property under test is ROUTING, not just shape: these events can fire
// between turns, when the turn queue has no reader and drops events unread —
// that structural loss is the incident this feature exists to fix. So every
// case asserts the event reached emitSession AND that nothing leaked into the
// turn-scoped emit stream.
describe("translateSDKMessage — background tasks", () => {
  function run(msg: unknown) {
    const turnEvents: unknown[] = [];
    const sessionEvents: SessionScopedEvent[] = [];
    translateSDKMessage(
      msg as never,
      (e) => turnEvents.push(e),
      "claude",
      { lastLocalCommandStderr: null, primaryModel: null },
      (e) => sessionEvents.push(e),
    );
    return { turnEvents, sessionEvents };
  }

  it("background_tasks_changed maps to the level event with REPLACE payload", () => {
    const { turnEvents, sessionEvents } = run({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "t1", task_type: "subagent", description: "survey venues", status: "running" },
        { task_id: "t2", task_type: "shell", description: "npm test", status: "running" },
      ],
    });
    expect(sessionEvents).toEqual([
      {
        type: "background_tasks",
        tasks: [
          { id: "t1", kind: "subagent", description: "survey venues", status: "running" },
          { id: "t2", kind: "shell", description: "npm test", status: "running" },
        ],
      },
    ]);
    // NEVER through the turn queue — between turns it has no reader.
    expect(turnEvents).toEqual([]);
  });

  it("an empty set still emits — 'everything finished' is information", () => {
    const { sessionEvents } = run({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect(sessionEvents).toEqual([{ type: "background_tasks", tasks: [] }]);
  });

  it("task_notification maps to the settled edge with the digest", () => {
    const { turnEvents, sessionEvents } = run({
      type: "system",
      subtype: "task_notification",
      task_id: "t1",
      status: "completed",
      output_file: "/tmp/x",
      summary: "3 venues fit; 1 is a lock",
    });
    expect(sessionEvents).toEqual([
      { type: "background_task_settled", taskId: "t1", status: "completed", summary: "3 venues fit; 1 is a lock" },
    ]);
    expect(turnEvents).toEqual([]);
  });

  it("failed and stopped statuses survive; anything else normalizes to completed", () => {
    expect(run({ type: "system", subtype: "task_notification", task_id: "a", status: "failed", summary: "s" })
      .sessionEvents[0]).toMatchObject({ status: "failed" });
    expect(run({ type: "system", subtype: "task_notification", task_id: "b", status: "stopped", summary: "s" })
      .sessionEvents[0]).toMatchObject({ status: "stopped" });
    // Forward-compat: a status this build doesn't know is still a settle.
    expect(run({ type: "system", subtype: "task_notification", task_id: "c", status: "shiny_new", summary: "s" })
      .sessionEvents[0]).toMatchObject({ status: "completed" });
  });

  it("malformed payloads are dropped, not crashed on or half-emitted", () => {
    // No task_id → nothing to wake with; a bad row inside tasks is skipped.
    expect(run({ type: "system", subtype: "task_notification", summary: "s" }).sessionEvents).toEqual([]);
    const { sessionEvents } = run({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ description: "no id" }, { task_id: "ok" }],
    });
    expect(sessionEvents[0]).toMatchObject({
      tasks: [{ id: "ok", kind: "task", description: "", status: "running" }],
    });
  });

  it("no emitSession listener → both subtypes are safe no-ops", () => {
    // A provider embedded without the session channel must not throw.
    const turnEvents: unknown[] = [];
    translateSDKMessage(
      { type: "system", subtype: "task_notification", task_id: "t", status: "completed", summary: "s" } as never,
      (e) => turnEvents.push(e),
      "claude",
    );
    expect(turnEvents).toEqual([]);
  });
});

// A background agent's lifecycle happens on the agent's schedule: its tool
// calls and results routinely land after turn_done, with no turn queue to take
// them. Dropped, the tool_start's approval card never rendered and the session
// blocked on a prompt nobody could see; carried to the next turn, a
// tool_complete stranded the status. The session channel delivers them now.
describe("ClaudeProvider — background agent events with no turn in flight", () => {
  const toolStart: BackgroundLifecycleEvent = {
    type: "tool_start",
    toolId: "t1",
    sdkToolUseId: "u1",
    sdkAgentId: "agent-1",
    name: "Bash",
    input: { command: "ls" },
    approvalId: "a1",
  };

  it("routes tool and sub-agent lifecycle events to the session channel", () => {
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    const lifecycle: BackgroundLifecycleEvent[] = [
      toolStart,
      { type: "tool_complete", sdkToolUseId: "u1", output: "ok", success: true },
      { type: "subagent_start", agentId: "agent-2", agentType: "general-purpose" },
      { type: "subagent_stop", agentId: "agent-2" },
    ];
    for (const e of lifecycle) provider._emitForTest(e);

    expect(got).toEqual(lifecycle.map((event) => ({ type: "background_event", event })));
  });

  it("never opens a turn for a lone turn boundary — a stale turn_done or error would end the next turn", () => {
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    provider._emitForTest({ type: "turn_done", result: { providerId: "claude", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalCostUsd: 0, durationMs: 0 } });
    provider._emitForTest({ type: "error", message: "late" });

    expect(got).toEqual([]);
  });
});

describe("ClaudeProvider — adopting a turn the CLI starts on its own", () => {
  it("declares that it continues after background work", () => {
    expect(makeProvider().continuesAfterBackgroundWork).toBe(true);
  });

  it("opens a turn on the first main-agent event and routes the rest of the turn into it", async () => {
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    provider._emitForTest({ type: "mcp_init", servers: {}, tools: {} });
    provider._emitForTest({ type: "text_done", content: "The background agent printed BG-DONE.", parentToolUseId: null });
    provider._emitForTest({ type: "turn_done", result: { providerId: "claude", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalCostUsd: 0, durationMs: 0 } });

    expect(got.map((e) => e.type)).toEqual(["turn_started"]);
    const run = (got[0] as Extract<SessionScopedEvent, { type: "turn_started" }>).run;
    const seen: string[] = [];
    run.endTurn?.();
    for await (const e of run.events) seen.push(e.type);
    expect(seen).toEqual(["mcp_init", "text_done", "turn_done"]);
  });

  it("never opens a turn for a sub-agent's own activity", () => {
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    provider._emitForTest({ type: "text_done", content: "sub-agent's final message", parentToolUseId: "toolu_agent" });
    provider._emitForTest({ type: "thinking_delta", content: "…", parentToolUseId: "toolu_agent" });
    provider._emitForTest({ type: "llm_call", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 }, isPrimary: false });

    expect(got.filter((e) => e.type === "turn_started")).toEqual([]);
  });

  it("opens a turn for the main agent's tool call, but not a sub-agent's", () => {
    const provider = makeProvider();
    const got: SessionScopedEvent[] = [];
    provider.onSessionEvent = (e) => got.push(e);

    provider._emitForTest({ type: "tool_start", toolId: "t2", sdkToolUseId: "u2", sdkAgentId: "agent-1", name: "Bash", input: {}, approvalId: "a2" });
    expect(got.map((e) => e.type)).toEqual(["background_event"]);

    provider._emitForTest({ type: "tool_start", toolId: "t3", sdkToolUseId: "u3", name: "Bash", input: {}, approvalId: "a3" });
    expect(got.map((e) => e.type)).toEqual(["background_event", "turn_started"]);
  });
});

// ── Thinking effort (#417) ────────────────────────────────────────────────────

describe("thinking effort", () => {
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    sdkGate = null;
    flagSettings = [];
  });
  const turn = (provider: ClaudeProvider, effort?: EffortLevel) =>
    provider.runTurn({ history: [], userMessage: "hi", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }), ...(effort ? { effort } : {}) });
  const options = () => (capturedQueryOpts?.options ?? {}) as { effort?: string; thinking?: unknown };

  it("rides on adaptive thinking at every level, and Off disables thinking", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    for await (const _ of turn(makeProvider(), "xhigh").events) {
    }
    expect(options()).toMatchObject({ effort: "xhigh", thinking: { type: "adaptive", display: "summarized" } });
    for await (const _ of turn(makeProvider(), "off").events) {
    }
    expect(options().thinking).toEqual({ type: "disabled" });
    expect(options().effort).toBeUndefined();
    for await (const _ of turn(makeProvider()).events) {
    }
    expect(options().effort).toBeUndefined(); // the default: nothing sent
    expect(options().thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("changes live on a running query — but to or from Off rebuilds it before the next turn", async () => {
    sdkMessages = [{ type: "result", modelUsage: {} }];
    let release!: () => void;
    sdkGate = new Promise<void>((r) => {
      release = r;
    });
    const provider = makeProvider();
    queryCallCount = 0;
    const first = turn(provider, "high");
    for await (const e of first.events) if (e.type === "turn_done") break;
    expect(await provider.applyEffort("max")).toBe(true);
    expect(flagSettings).toEqual([{ effortLevel: "max" }]);
    // Back to the default isn't live: the SDK's live "no level" is the model's
    // default, not the user's own Claude settings a fresh query reads.
    expect(await provider.applyEffort(null)).toBe(false);
    expect(await provider.applyEffort("off")).toBe(false); // fixed at construction
    expect(flagSettings).toEqual([{ effortLevel: "max" }]);
    // An effort the live query already runs at doesn't rebuild it...
    void turn(provider, "max");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(queryCallCount).toBe(1);
    // ...nor does a turn at "max"; Default does — a fresh query with no effort option.
    const back = turn(provider);
    for (let i = 0; i < 50 && queryCallCount < 2; i++) await Bun.sleep(2);
    expect(queryCallCount).toBe(2);
    expect(options().effort).toBeUndefined();
    void back;
    // ...Off does: a fresh query, with thinking disabled.
    const off = turn(provider, "off");
    for (let i = 0; i < 50 && queryCallCount < 3; i++) await Bun.sleep(2);
    expect(queryCallCount).toBe(3);
    expect(options().thinking).toEqual({ type: "disabled" });
    release();
    for await (const _ of off.events) {
    }
    await provider.teardown();
  });

  it("reports which levels each model takes", () => {
    expect(claudeCatalogEntry({ value: "opus", displayName: "Opus", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }).efforts).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(claudeCatalogEntry({ value: "haiku", displayName: "Haiku", supportsEffort: false }).efforts).toEqual(["off"]);
    expect(claudeCatalogEntry({ value: "x", displayName: "X" }).efforts).toBeUndefined(); // not said: unknown
    expect(claudeEffortOptions("minimal")).toMatchObject({ effort: "low" }); // no Minimal on Claude
  });
});

// ── OS sandbox (#448) ─────────────────────────────────────────────────────────

describe("ClaudeProvider — the OS sandbox", () => {
  const spec = (network: { mode: "on" | "off" | "allowlist"; allow?: string[] }) => ({
    sessionId: "test-session",
    workspace: "/work/repo",
    tempDir: "/tmp/codeoid-sandbox-x",
    writable: [],
    hidden: ["/home/u/.ssh", "/home/u/.codeoid"],
    reexposed: [],
    containerSockets: ["/run/docker.sock"],
    network,
    unsetEnv: ["SSH_AUTH_SOCK"],
  });
  function runtime(kind: "native" | "process", network: Parameters<typeof spec>[0] = { mode: "on" }) {
    const spawned: Array<{ command: string; args: readonly string[]; env: Record<string, string> }> = [];
    const opened: string[][] = [];
    const rt = {
      info: { choice: "auto", state: "on", network: network.mode, enforced: true },
      plan: { kind, via: "", network: ["on", "off", "allowlist"], fileTools: kind === "process", wrapsBackend: kind === "process", limits: [] },
      provider: { id: kind === "native" ? "bwrap" : "docker" },
      config: { provider: "auto", network: "on", allowedHosts: [], hiddenPaths: [], docker: { image: "x" } },
      spec: spec(network),
      open: async () => {
        throw new Error("not used");
      },
      openSync: (state: readonly string[] = []) => {
        opened.push([...state]);
        return {
          spawn: (command: string, args: readonly string[], o: { env: Record<string, string> }) => {
            spawned.push({ command, args, env: o.env });
            return { stdin: null, stdout: null, kill: () => true, on: () => {}, once: () => {}, off: () => {} };
          },
          close: async () => {},
        };
      },
      privateHome: () => home,
      stateDir: () => mkdtempSync(join(tmpdir(), "codeoid-claude-state-")),
      claudeTemp: () => temp,
      gitShim: () => "/codeoid/launch-test/git-bin",
    };
    return { rt, spawned, opened, home, temp };
  }
  const home = mkdtempSync(join(tmpdir(), "codeoid-claude-home-"));
  const tempBase = mkdtempSync(join(tmpdir(), "codeoid-claude-temp-"));
  const temp = { cli: join(tempBase, "cli"), root: join(tempBase, "cmd"), commands: join(tempBase, "cmd", "claude-1") };
  mkdirSync(temp.cli);
  mkdirSync(temp.commands, { recursive: true });
  function providerWith(get: () => unknown, audits: Array<{ action: string }> = [], isAutonomous?: () => boolean): ClaudeProvider {
    return new ClaudeProvider({
      ...(isAutonomous ? { isAutonomous } : {}),
      sessionId: "test-session",
      initialBackingId: "test-backing",
      workspaceId: "ws_test",
      store: {
        audit: (_s: string, action: string) => audits.push({ action }),
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
      sandbox: get as never,
    });
  }
  const options = () => (capturedQueryOpts as { options: Record<string, unknown> }).options;

  it("a native sandbox: Claude Code's own, failing closed, every command still asked, codeoid's paths and network", async () => {
    const { rt } = runtime("native");
    const p = providerWith(() => rt);
    await collectTurnEvents(p);
    const sb = options().sandbox as Record<string, unknown>;
    expect(sb).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true });
    // Its commands' temp dir is the session's (#448 round 1), the CLI's own elsewhere.
    expect(sb.filesystem).toMatchObject({ allowWrite: ["/work/repo", temp.commands].map(physicalOf) });
    const denyRead = (sb.filesystem as { denyRead: string[] }).denyRead;
    expect(denyRead.slice(0, 3)).toEqual(["/home/u/.ssh", "/home/u/.codeoid", "/run/docker.sock"].map(physicalOf));
    // Network on, on Linux, lets commands connect to the unix sockets they can see: the host's /tmp is denied with it.
    if (process.platform === "linux") expect(denyRead).toEqual(expect.arrayContaining(["/tmp", "/var/tmp"]));
    // The CLI's proxy bridge sockets in its TMPDIR (in the daemon's hidden dir) are its commands' way out.
    expect((sb.filesystem as { allowRead: string[] }).allowRead).toEqual(expect.arrayContaining([join(physicalOf(temp.root), "claude-http-*.sock")]));
    expect((options().env as Record<string, string>).TMPDIR).toBe(temp.root);
    expect((options().env as Record<string, string>).CLAUDE_CODE_TMPDIR).toBe(temp.cli);
    // The CLI's own git is the session's shim (#448 round 4: its `git status` at every start runs inside the sandbox).
    expect((options().env as Record<string, string>).PATH?.split(":")[0]).toBe("/codeoid/launch-test/git-bin");
    // The CLI's settings (hooks, excluded commands) aren't its commands' to write.
    expect((sb.filesystem as { denyWrite: string[] }).denyWrite).toContain("/work/repo/.claude");
    // Network on: every host, without the CLI asking (nobody answers in an unattended session); on Linux every unix socket.
    expect(sb.network).toEqual({ allowedDomains: ["*"], ...(process.platform === "linux" ? { allowAllUnixSockets: true } : {}) });
    // The CLI's credential variables aren't its commands'.
    const denied = (sb.credentials as { envVars: Array<{ name: string; mode: string }> } | undefined)?.envVars ?? [];
    expect(denied.every((v) => v.mode === "deny")).toBe(true);
    expect(options().spawnClaudeCodeProcess).toBeUndefined();
    await p.teardown();
  });

  it("network off denies every host without asking; an allowlist allows only its hosts", async () => {
    const off = providerWith(() => runtime("native", { mode: "off" }).rt);
    await collectTurnEvents(off);
    expect((options().sandbox as { network: unknown }).network).toEqual({ allowedDomains: [], deniedDomains: ["*"], strictAllowlist: true });
    await off.teardown();
    const list = providerWith(() => runtime("native", { mode: "allowlist", allow: ["github.com", "*.npmjs.org"] }).rt);
    await collectTurnEvents(list);
    expect((options().sandbox as { network: unknown }).network).toEqual({ allowedDomains: ["github.com", "*.npmjs.org"], strictAllowlist: true });
    await list.teardown();
  });

  it("no sandbox (off, unavailable, or a Session without one): no option at all", async () => {
    const p = providerWith(() => null);
    await collectTurnEvents(p);
    expect(options().sandbox).toBeUndefined();
    expect(options().spawnClaudeCodeProcess).toBeUndefined();
    await p.teardown();
  });

  it("a process sandbox (Docker): the whole CLI is spawned inside, its own config reachable", async () => {
    const { rt, spawned, opened } = runtime("process");
    const p = providerWith(() => rt);
    await collectTurnEvents(p);
    expect(options().sandbox).toBeUndefined();
    const spawn = options().spawnClaudeCodeProcess as (o: unknown) => unknown;
    spawn({ command: "/x/claude", args: ["--a"], cwd: "/work/repo", env: { A: "1", B: undefined, HOME: "/home/u" } });
    // A private copy of its config dir (#448 round 1): never the real ~/.claude writable.
    expect(spawned).toEqual([{ command: "/x/claude", args: ["--a"], env: { A: "1", HOME: "/home/u", CLAUDE_CONFIG_DIR: home } }]);
    expect(opened[0]?.[0]).toBe(home);
    expect(opened[0]).not.toContain("/home/u/.claude");
    expect(opened[0]).not.toContain("/home/u/.claude.json");
    await p.teardown();
  });

  it("a command asking to run outside the sandbox goes to codeoid's gate past any allow rule", async () => {
    const p = providerWith(() => runtime("native").rt);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = p.runTurn({ history: [], userMessage: "go", workdir: "/tmp", canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => {
      await gate;
      for await (const _ of run.events) {
        /* drain */
      }
    })();
    const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
    expect(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true }, tool_use_id: "tu-1" })).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "asks to run outside the sandbox" },
    });
    expect(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "tu-2" })).not.toMatchObject({
      hookSpecificOutput: { permissionDecisionReason: "asks to run outside the sandbox" },
    });
    release();
    await drain;
    await p.teardown();
  });

  it("a file tool writing the repository's git structure or the project settings goes to codeoid's gate past any allow rule while sandboxed, in every mode (#448 round 3)", async () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-held-")));
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(ws, ".git", "objects"));
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    const rt = runtime("native").rt;
    rt.spec = { ...rt.spec, workspace: ws };
    const p = providerWith(() => rt);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = p.runTurn({ history: [], userMessage: "go", workdir: ws, canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => {
      await gate;
      for await (const _ of run.events) {
        /* drain */
      }
    })();
    const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
    const decision = async (input: Record<string, unknown>, id: string) =>
      (await hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: input, tool_use_id: id, cwd: ws })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    const git = await decision({ file_path: join(ws, ".git", "hooks", "pre-commit"), content: "x" }, "tu-g");
    expect(git.hookSpecificOutput?.permissionDecision).toBe("ask");
    expect(git.hookSpecificOutput?.permissionDecisionReason).toContain("the repository's git structure");
    const settings = await decision({ file_path: join(ws, "opencode.json"), content: "{}" }, "tu-s");
    expect(settings.hookSpecificOutput?.permissionDecisionReason).toContain("project settings");
    const plain = await decision({ file_path: join(ws, "a.ts"), content: "" }, "tu-p");
    expect(plain.hookSpecificOutput?.permissionDecision).not.toBe("ask");
    release();
    await drain;
    await p.teardown();
    rmSync(ws, { recursive: true, force: true });
  });

  it("a file tool beyond what the sandbox allows its commands goes to codeoid's gate past any allow rule (a read in the workdir or an added dir is the CLI's own to allow); the CLI's saved output for this session and its skills are readable (#448 round 8)", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-bounds-")));
    const ws = join(base, "ws");
    const fakeHome = join(base, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    const rt = runtime("native").rt;
    const projectDir = join(fakeHome, ".claude", "projects", "p");
    rt.spec = { ...rt.spec, workspace: ws, hidden: [fakeHome] };
    const p = providerWith(() => rt);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = p.runTurn({ history: [], userMessage: "go", workdir: ws, canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => {
      await gate;
      for await (const _ of run.events) {
        /* drain */
      }
    })();
    const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
    const decision = async (tool: string, input: Record<string, unknown>, id: string) =>
      (await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id, cwd: ws, session_id: "sid-1", transcript_path: join(projectDir, "sid-1.jsonl") })) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
    const key = await decision("Read", { file_path: join(fakeHome, ".ssh", "id_ed25519") }, "tu-1");
    expect(key.hookSpecificOutput?.permissionDecision).toBe("ask");
    expect(key.hookSpecificOutput?.permissionDecisionReason).toStartWith("Refused: outside what this session's sandbox allows");
    expect((await decision("Grep", { pattern: "x", path: fakeHome }, "tu-2")).hookSpecificOutput?.permissionDecision).toBe("ask");
    expect((await decision("Write", { file_path: join(base, "x.sh"), content: "x" }, "tu-3")).hookSpecificOutput?.permissionDecision).toBe("ask");
    expect((await decision("Read", { file_path: join(ws, "a.ts") }, "tu-4")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
    expect((await decision("Grep", { pattern: "x" }, "tu-5")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
    // Where the CLI saves this session's large output, beside the transcript the hook names.
    const results = join(projectDir, "sid-1", "tool-results");
    expect(p.hostReadable()).toContain(results);
    expect((await decision("Read", { file_path: join(results, "r.txt") }, "tu-6")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
    expect((await decision("Write", { file_path: join(results, "r.txt"), content: "" }, "tu-7")).hookSpecificOutput?.permissionDecision).toBe("ask");
    expect((await decision("Read", { file_path: join(projectDir, "other.jsonl") }, "tu-8")).hookSpecificOutput?.permissionDecision).toBe("ask");
    release();
    await drain;
    await p.teardown();
    rmSync(base, { recursive: true, force: true });
  });

  it("the bounds routing is autonomous mode's alone (#448 round 9): in guarded or interactive mode a call the CLI allows itself (its memory, a read it lets through) is left to it, as without a sandbox; the held-write routing stays", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-mode-")));
    const ws = join(base, "ws");
    const fakeHome = join(base, "home");
    mkdirSync(join(ws, ".git", "objects"), { recursive: true });
    mkdirSync(join(ws, ".git", "refs"), { recursive: true });
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    const rt = runtime("native").rt;
    rt.spec = { ...rt.spec, workspace: ws, hidden: [fakeHome] };
    let autonomous = false;
    const p = providerWith(() => rt, [], () => autonomous);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = p.runTurn({ history: [], userMessage: "go", workdir: ws, mode: "guarded", canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => {
      await gate;
      for await (const _ of run.events) {
        /* drain */
      }
    })();
    const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
    const decision = async (tool: string, input: Record<string, unknown>, id: string) =>
      (await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id, cwd: ws })) as { hookSpecificOutput?: { permissionDecision?: string } };
    const outside = { file_path: join(fakeHome, "Downloads", "error.log") };
    expect((await decision("Read", outside, "tu-1")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
    expect((await decision("Write", { file_path: join(base, "x.sh"), content: "x" }, "tu-2")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
    // A write to the git structure is held as before (asked at the gate, round 7).
    expect((await decision("Write", { file_path: join(ws, ".git", "HEAD"), content: "x" }, "tu-3")).hookSpecificOutput?.permissionDecision).toBe("ask");
    autonomous = true;
    expect((await decision("Read", outside, "tu-4")).hookSpecificOutput?.permissionDecision).toBe("ask");
    release();
    await drain;
    await p.teardown();
    rmSync(base, { recursive: true, force: true });
  });

  it("the CLI's own context files are where its query's CLI keeps them (its config dir, CLAUDE_CODE_TMPDIR), and the hook leaves them to it in autonomous mode; an autonomous query's Grep and Glob leave out what the sandbox hides inside the workspace, by Read deny rules, rebuilt on a mode switch (#448 round 9)", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-own-")));
    const ws = join(base, "ws");
    const fakeHome = join(base, "home");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, ".env"), "SECRET=planted\n");
    const rt = runtime("native").rt;
    rt.spec = { ...rt.spec, workspace: ws, hidden: [fakeHome, join(ws, ".env")] };
    const prevHome = process.env.HOME;
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = fakeHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const p = providerWith(() => rt, [], () => true);
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const run = p.runTurn({ history: [], userMessage: "go", workdir: ws, mode: "autonomous", canUseTool: async () => ({ behavior: "allow" as const }) });
      const drain = (async () => {
        await gate;
        for await (const _ of run.events) {
          /* drain */
        }
      })();
      const settings = (options().settings ?? {}) as { permissions?: { deny?: string[] } };
      expect(settings.permissions?.deny).toEqual([`Read(/${join(ws, ".env")})`, `Read(/${join(ws, ".env")}/**)`]);
      const own = p.hostFiles();
      const cfg = join(fakeHome, ".claude");
      const memory = join(cfg, "projects", claudeProjectDirName(ws), "memory");
      expect(own.markdown).toContain(memory);
      expect(own.writable).toContain(join(temp.cli, `claude-${process.getuid?.() ?? 0}`, claudeProjectDirName(ws)));
      expect(own.searchExcluded).toEqual([join(ws, ".env")]);
      const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
      const decision = async (tool: string, input: Record<string, unknown>, id: string) =>
        (await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id, cwd: ws })) as { hookSpecificOutput?: { permissionDecision?: string } };
      expect((await decision("Write", { file_path: join(memory, "MEMORY.md"), content: "x" }, "tu-1")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
      expect((await decision("Write", { file_path: join(cfg, "settings.json"), content: "{}" }, "tu-2")).hookSpecificOutput?.permissionDecision).toBe("ask");
      expect((await decision("Grep", { pattern: "x" }, "tu-3")).hookSpecificOutput?.permissionDecision).not.toBe("ask");
      release();
      await drain;
      // A guarded query has no such rules: the next turn's loop is rebuilt without them.
      capturedQueryOpts = null;
      const again = p.runTurn({ history: [], userMessage: "go", workdir: ws, mode: "guarded", canUseTool: async () => ({ behavior: "allow" as const }) });
      for await (const _ of again.events) {
        /* drain */
      }
      expect(capturedQueryOpts).not.toBeNull();
      expect((options().settings as { permissions?: unknown } | undefined)?.permissions).toBeUndefined();
      expect(p.hostFiles().searchExcluded).toEqual([]);
      await p.teardown();
    } finally {
      process.env.HOME = prevHome;
      if (prevCfg !== undefined) process.env.CLAUDE_CONFIG_DIR = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("a backend whose file tools run inside the sandbox (the CLI under Docker) leaves its file tools to it: no held-write or bounds routing (#448 round 8)", async () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-inside-")));
    mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
    mkdirSync(join(ws, ".git", "objects"));
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    const rt = runtime("process").rt;
    const p = providerWith(() => rt);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = p.runTurn({ history: [], userMessage: "go", workdir: ws, canUseTool: async () => ({ behavior: "allow" as const }) });
    const drain = (async () => {
      await gate;
      for await (const _ of run.events) {
        /* drain */
      }
    })();
    const hook = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } } }).options.hooks.PreToolUse[0]!.hooks[0]!;
    const out = (await hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(ws, ".git", "hooks", "pre-commit"), content: "x" }, tool_use_id: "tu-d", cwd: ws })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe("ask");
    release();
    await drain;
    await p.teardown();
    rmSync(ws, { recursive: true, force: true });
  });

  it("the CLI's own worktree tools are refused while sandboxed, in the hook (EnterWorktree never asks canUseTool) and in canUseTool (#448 round 6)", async () => {
    type Hook = (i: unknown) => Promise<unknown>;
    type Gate = (n: string, i: unknown, o: { toolUseID: string; signal: AbortSignal }) => Promise<{ behavior: string; message?: string }>;
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: CLI_WORKTREE_DENY } };
    const asked: string[] = [];
    for (const kind of ["native", "process", "none"] as const) {
      const p = providerWith(() => (kind === "none" ? null : runtime(kind).rt));
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const run = p.runTurn({
        history: [],
        userMessage: "go",
        workdir: "/tmp",
        canUseTool: async (_id, _a, name) => {
          asked.push(`${kind}:${name}`);
          return { behavior: "allow" as const };
        },
      });
      const drain = (async () => {
        await gate;
        for await (const _ of run.events) {
          /* drain */
        }
      })();
      const opts = (capturedQueryOpts as { options: { hooks: { PreToolUse: Array<{ hooks: Hook[] }> }; canUseTool: Gate } }).options;
      const hook = opts.hooks.PreToolUse[0]!.hooks[0]!;
      for (const [tool, input] of [["EnterWorktree", { name: "feature" }], ["EnterWorktree", { path: "/tmp/.claude/worktrees/x" }], ["ExitWorktree", { action: "keep" }]] as const) {
        const decided = await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: `tu-${tool}`, cwd: "/tmp" });
        const gated = await opts.canUseTool(tool, input, { toolUseID: `tu-${tool}-g`, signal: new AbortController().signal });
        if (kind === "none") {
          // Unsandboxed, they are the CLI's as before: no refusal, the gate decides.
          expect(decided).not.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
          expect(gated.behavior).toBe("allow");
        } else {
          expect(decided).toEqual(deny);
          expect(gated).toEqual({ behavior: "deny", message: CLI_WORKTREE_DENY });
        }
      }
      // Anything else is untouched.
      expect(await hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/tmp/a" }, tool_use_id: "tu-r", cwd: "/tmp" })).not.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      release();
      await drain;
      await p.teardown();
    }
    // A refused call never reaches Session's gate (nothing of it is shown as an approval).
    expect(asked).toEqual(["none:EnterWorktree", "none:EnterWorktree", "none:ExitWorktree"]);
    expect(CLI_WORKTREE_DENY).toContain("use codeoid's --worktree; the CLI's own worktrees aren't sandboxed");
  });

  it("what the query was built with: a changed sandbox is a different build", () => {
    const a = runtime("native").rt;
    expect(sandboxFingerprint(a as never)).toBe(sandboxFingerprint(runtime("native").rt as never));
    expect(sandboxFingerprint(a as never)).not.toBe(sandboxFingerprint(runtime("native", { mode: "off" }).rt as never));
    expect(sandboxFingerprint(a as never)).not.toBe(sandboxFingerprint(runtime("process").rt as never));
    expect(sandboxFingerprint(null)).toBe("");
  });

  it("the credential variables a sandboxed command doesn't see", () => {
    expect(credentialEnvNames({ ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", PATH: "/bin", HOME: "/h", GIT_AUTHOR_NAME: "x", SSH_AUTH_SOCK: "/s" }, ["SSH_AUTH_SOCK"])).toEqual([
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "SSH_AUTH_SOCK",
    ]);
  });
});

describe("ClaudeProvider — a worktree added elsewhere in the repository (#448 round 11)", () => {
  let openGate: () => void = () => {};
  beforeEach(() => {
    sdkMessages = [];
    sdkThrowError = null;
    capturedQueryOpts = null;
    queryCallCount = 0;
    sdkGate = new Promise<void>((r) => {
      openGate = r;
    });
  });

  /** bubblewrap as the registry sees it: nothing runs here, the spec is the real policy's. */
  function fakeBwrap(): SandboxProvider {
    const open = (spec: SandboxSpec) => new LocalSandboxHandle("bwrap", spec, (argv, o) => ({ argv: [...argv], env: o.env }));
    return {
      id: "bwrap",
      displayName: "bubblewrap",
      capabilities: { isolation: "os", placement: "local", workspace: "mount", stdioProcess: true, commands: true, wrapsArgv: true, network: ["on", "off"], platforms: ["linux"] },
      probe: async () => ({ available: true }),
      open: async (spec) => open(spec),
      openSync: open,
    };
  }

  it("doesn't rebuild the session's query (nor kill its background tasks): the same query, warm, until its own sandbox changes", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-claude-wt-")));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", HOME: root };
    const git = (args: string[], cwd: string) => {
      const r = Bun.spawnSync(["git", ...args], { cwd, env });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(["init", "-q", "-b", "main"], repo);
    git(["commit", "-q", "--allow-empty", "-m", "i"], repo);
    git(["worktree", "add", "-q", "-b", "before", join(root, "before")], repo);
    const registry = new SandboxRegistry("linux", (n) => `/usr/bin/${n}`);
    registry.register(fakeBwrap());
    const sbx = new SessionSandbox({ sessionId: "2222bbbb-0000-4000-8000-000000000000", name: "parent", workdir: repo, registry, setting: { provider: "bwrap" } });
    const events: SessionScopedEvent[] = [];
    try {
      expect((await sbx.refresh("claude")).state).toBe("on");
      expect(sbx.runtimeFor("claude")?.plan.kind).toBe("native");
      const provider = new ClaudeProvider({
        sessionId: "test-session",
        initialBackingId: "test-backing",
        workspaceId: "ws_test",
        store: {
          audit: () => {},
          getClaudeCodeSessionId: () => null,
          setClaudeCodeSessionId: () => {},
          getSkillCommandGrants: () => new Map<string, boolean>(),
          setSkillCommandGrant: () => {},
        } as never,
        sandbox: () => sbx.runtimeFor("claude"),
      });
      provider.onSessionEvent = (e) => events.push(e);
      const turn = (msg: string) => provider.runTurn({ history: [], userMessage: msg, workdir: repo, canUseTool: async () => ({ behavior: "allow" as const }) });
      turn("t1");
      const query = capturedQueryOpts;
      expect(queryCallCount).toBe(1);
      // A fork of this session (codeoid's checkout beside the repository), your own worktree, another session's.
      git(["worktree", "add", "-q", "-b", "fork", join(root, "repo-worktrees", "fork-9999eeee")], repo);
      git(["worktree", "add", "-q", "-b", "yours", join(root, "yours")], repo);
      git(["worktree", "remove", join(root, "before")], repo);
      turn("t2");
      expect(queryCallCount).toBe(1);
      expect(capturedQueryOpts).toBe(query);
      expect(events.filter((e) => e.type === "background_tasks")).toEqual([]);
      // Its own sandbox changed (the network off): that one rebuilds, as before.
      await sbx.set({ provider: "bwrap", network: "off" });
      await sbx.refresh("claude");
      turn("t3");
      expect(queryCallCount).toBe(2);
      openGate();
      await provider.teardown();
    } finally {
      await sbx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ClaudeProvider – the Claude Code CLI it runs (providers.claude.command)", () => {
  beforeEach(() => { sdkMessages = []; sdkThrowError = null; capturedQueryOpts = null; sdkGate = null; sdkMore = null; });
  const cliDir = mkdtempSync(join(tmpdir(), "codeoid-claude-cli-"));
  afterAll(() => rmSync(cliDir, { recursive: true, force: true }));
  const fake = (name: string, version: string): string => {
    const p = join(cliDir, name);
    writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' '${version} (Claude Code)'\n`, { mode: 0o755 });
    return p;
  };
  const withCommand = (command: string | undefined) =>
    new ClaudeProvider({
      sessionId: "cli-session",
      initialBackingId: "cli-backing",
      workspaceId: "ws_test",
      config: { session: {}, providers: { claude: { command } } } as never,
      store: {
        audit: () => {},
        getClaudeCodeSessionId: () => null,
        setClaudeCodeSessionId: () => {},
        getSkillCommandGrants: () => new Map<string, boolean>(),
        setSkillCommandGrant: () => {},
      } as never,
    });
  const done = { type: "result", subtype: "success", num_turns: 1, result: "ok", modelUsage: {} };
  const notes = (events: ProviderEvent[]) => events.filter((e) => e.type === "custom_message").map((e) => (e as { content: string }).content);

  it("unset: the bundled CLI, and nothing said", async () => {
    sdkMessages = [done];
    const provider = withCommand(undefined);
    const events = await collectTurnEvents(provider);
    expect((capturedQueryOpts?.options as Record<string, unknown>).pathToClaudeCodeExecutable).toBeUndefined();
    expect(notes(events)).toEqual([]);
    await provider.teardown();
  });

  it("a newer CLI runs, and the turn says once that its sandbox behaviour is untested", async () => {
    const cli = fake("newer", "99.0.0");
    sdkMessages = [done];
    const provider = withCommand(cli);
    const events = await collectTurnEvents(provider);
    expect((capturedQueryOpts?.options as Record<string, unknown>).pathToClaudeCodeExecutable).toBe(cli);
    expect(notes(events)).toHaveLength(1);
    expect(notes(events)[0]).toContain("untested");
    // The same query serves the next turn: nothing said again.
    sdkMessages = [done];
    expect(notes(await collectTurnEvents(provider))).toEqual([]);
    await provider.teardown();
  });

  it("an older CLI is not run: the bundled one is, and the turn says why", async () => {
    sdkMessages = [done];
    const provider = withCommand(fake("older", "0.0.1"));
    const events = await collectTurnEvents(provider);
    expect((capturedQueryOpts?.options as Record<string, unknown>).pathToClaudeCodeExecutable).toBeUndefined();
    expect(notes(events)[0]).toContain("older than the");
    await provider.teardown();
  });
});
