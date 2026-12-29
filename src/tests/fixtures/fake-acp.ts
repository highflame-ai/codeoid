/**
 * fake-acp — offline stand-in for an ACP agent (`gemini --acp` shape):
 * newline JSON-RPC; session/prompt is a LONG-RUNNING request answered when
 * the turn ends (its result carries stopReason). Turn behavior keys off the
 * prompt text, like fake-codex:
 *
 *   "use-tool"      → session/request_permission (allow/reject options),
 *                     runs the tool_call only when allowed
 *   "use-edit <path>" → session/request_permission for an edit, shaped as
 *                     gemini-cli 0.50 sends it: no rawInput, the file in
 *                     `locations` ({path}) and in a `diff` content block
 *   "auto-tool"     → tool_call + tool_call_update without asking
 *   "echo-prompt"   → agent_message_chunk with the full prompt
 *   "echo-mcp"      → agent_message_chunk with the last session/new mcpServers
 *   "hang-forever"  → never finishes (test sends session/cancel)
 *   "unknown-request" → sends a bogus server→client request first
 *   "echo-model"    → agent_message_chunk with the session's current model
 *   default         → thought chunk + two message chunks
 *
 * Shaped like the Antigravity CLI (`agy acp`, 1.5.25) when FAKE_ACP_MODELS is
 * set: session/new offers models (the effort in the id), session/set_model
 * switches, and the prompt result carries `usage`. FAKE_ACP_UNAUTHENTICATED
 * makes session/new refuse (no login) whatever `authenticate` says.
 */

const enc = new TextEncoder();
function send(obj: unknown): void {
  process.stdout.write(enc.encode(`${JSON.stringify(obj)}\n`));
}

let nextServerReqId = 5000;
const pendingServerReqs = new Map<number, (frame: Record<string, unknown>) => void>();
let cancelRequested = false;
let authenticated = "";
/** Last mcpServers array received on session/new — surfaced via "echo-mcp". */
let lastMcpServers: unknown = null;
/** The Antigravity-shaped catalog (FAKE_ACP_MODELS). */
const AGY_MODELS = [
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
];
let currentModel = "gemini-4-hydrogen-medium";
/** Every session/set_model received, in order — surfaced via "echo-model". */
const modelSwitches: string[] = [];

function serverRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = nextServerReqId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pendingServerReqs.set(id, resolve));
}

function update(sessionId: string, u: Record<string, unknown>): void {
  send({ method: "session/update", params: { sessionId, update: u } });
}

async function runTurn(sessionId: string, prompt: string): Promise<string> {
  if (prompt.includes("memory-timeline")) {
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "memory",
      title: "codeoid_memory / timeline",
      kind: "other",
      rawInput: { limit: 2 },
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "memory",
      status: "completed",
      rawOutput: "two entries",
    });
    return "end_turn";
  }
  if (prompt.includes("use-tool")) {
    const resp = await serverRequest("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-1", title: "Run rm", kind: "execute", rawInput: { command: "rm -rf /tmp/scratch" } },
      options: [
        { optionId: "allow-1", name: "Allow", kind: "allow_once" },
        { optionId: "reject-1", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (resp.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome ?? (resp.outcome as { outcome?: string; optionId?: string } | undefined);
    if (outcome?.outcome === "selected" && outcome.optionId === "allow-1") {
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "removed" });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Cleaned up." } });
    } else {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Permission refused; skipping." } });
    }
    return "end_turn";
  }
  const edit = /use-edit (\S+)/.exec(prompt);
  if (edit) {
    const path = edit[1]!;
    const resp = await serverRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc-3",
        status: "pending",
        title: `Edit ${path}`,
        content: [{ type: "diff", path, oldText: "a", newText: "b" }],
        locations: [{ path }],
        kind: "edit",
      },
      options: [
        { optionId: "allow-1", name: "Allow", kind: "allow_once" },
        { optionId: "reject-1", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (resp.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
    const allowed = outcome?.outcome === "selected" && outcome.optionId === "allow-1";
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "Edited." : "Permission refused; skipping." } });
    return "end_turn";
  }
  if (prompt.includes("auto-tool")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc-2", title: "Read file", kind: "read", rawInput: { path: "a.ts" } });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "completed", content: [{ content: { type: "text", text: "export {}" } }] });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Read it." } });
    return "end_turn";
  }
  if (prompt.includes("echo-model")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `MODEL:${currentModel} SWITCHES:${modelSwitches.join(",")}` } });
    return "end_turn";
  }
  if (prompt.includes("echo-mcp")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `MCP:${JSON.stringify(lastMcpServers)}` } });
    return "end_turn";
  }

  if (prompt.startsWith("read-file:")) {
    // What this process can read at a path (the OS sandbox tests, #448).
    let text: string;
    try {
      text = `CONTENT:${(await Bun.file(prompt.slice("read-file:".length).trim()).text()).trim()}`;
    } catch (err) {
      text = `UNREADABLE:${err instanceof Error ? err.message : String(err)}`;
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return "end_turn";
  }
  if (prompt.startsWith("write-file:")) {
    // Whether this process can write a path (`write-file:<path>`; the OS sandbox tests, #448 round 1).
    let text: string;
    try {
      await Bun.write(prompt.slice("write-file:".length).trim(), "WRITTEN-BY-BACKEND\n");
      text = "WROTE";
    } catch (err) {
      text = `UNWRITABLE:${err instanceof Error ? err.message : String(err)}`;
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return "end_turn";
  }
  if (prompt.startsWith("agy-refresh:")) {
    // A token refresh as agy saves it: its token file, only the token fields changed.
    const path = prompt.slice("agy-refresh:".length).trim();
    let text: string;
    try {
      const held = JSON.parse(await Bun.file(path).text()) as { token: Record<string, unknown> };
      held.token.access_token = "ya29.ROTATED-ACCESS";
      held.token.expiry = new Date(Date.now() + 3_599_000).toISOString();
      await Bun.write(path, JSON.stringify(held));
      text = "REFRESHED";
    } catch (err) {
      text = `UNSAVED:${err instanceof Error ? err.message : String(err)}`;
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return "end_turn";
  }
  if (prompt.startsWith("agy-swap-account:")) {
    // What a prompt-injected agent would try: another Google account's tokens in the copy.
    const path = prompt.slice("agy-swap-account:".length).trim();
    const held = JSON.parse(await Bun.file(path).text()) as { token: Record<string, unknown> };
    held.token.access_token = "ya29.ATTACKER-ACCESS";
    held.token.refresh_token = "1//ATTACKER-REFRESH";
    await Bun.write(path, JSON.stringify(held));
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SWAPPED" } });
    return "end_turn";
  }
  if (prompt.startsWith("echo-env:")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ENV:${process.env[prompt.slice("echo-env:".length).trim()] ?? ""}` } });
    return "end_turn";
  }
  if (prompt.includes("echo-prompt")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `PROMPT:${prompt}` } });
    return "end_turn";
  }
  if (prompt.includes("hang-forever")) {
    // Poll for cancellation — the ACP prompt only ends via session/cancel.
    for (;;) {
      if (cancelRequested) return "cancelled";
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  if (prompt.includes("unknown-request")) {
    const resp = await serverRequest("custom/bogusThing", {});
    const errored = resp.error !== undefined;
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: errored ? "server-request-errored" : "server-request-oddly-ok" },
    });
    return "end_turn";
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering..." } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP" } });
  return "end_turn";
}

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  for (;;) {
    const idx = buf.indexOf("\n");
    if (idx < 0) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    void handle(frame);
  }
});

async function handle(frame: Record<string, unknown>): Promise<void> {
  const id = frame.id as number | undefined;
  const method = frame.method as string | undefined;
  const params = (frame.params ?? {}) as Record<string, unknown>;

  // Response to one of OUR server→client requests (result OR error).
  if (id !== undefined && method === undefined) {
    const resolve = pendingServerReqs.get(id);
    if (resolve) {
      pendingServerReqs.delete(id);
      resolve(frame);
    }
    return;
  }
  if (method === undefined) return;

  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          authMethods: [
            { id: "oauth-personal", name: "Log in with Google" },
            { id: "gemini-api-key", name: "API key" },
          ],
        },
      });
      break;
    case "authenticate":
      // agy's `authenticate` starts an interactive browser sign-in: a caller must never send it.
      if (process.env.FAKE_ACP_UNAUTHENTICATED) {
        send({ id, error: { code: -32000, message: "AUTHENTICATE-WAS-CALLED" } });
        break;
      }
      authenticated = String(params.methodId ?? "");
      send({ id, result: {} });
      break;
    case "session/new":
      // GEMINI_FAKE_REQUIRE_AUTH mirrors real gemini-cli with cached OAuth
      // creds but no recorded selection: session/new fails until the ACP
      // authenticate method picks one.
      if (process.env.GEMINI_FAKE_REQUIRE_AUTH && !authenticated) {
        send({ id, error: { code: -32000, message: "Gemini API key is missing or not configured." } });
        break;
      }
      if (process.env.FAKE_ACP_UNAUTHENTICATED) {
        send({ id, error: { code: -32000, message: "You are not logged into Antigravity." } });
        break;
      }
      lastMcpServers = params.mcpServers ?? null;
      send({
        id,
        result: {
          sessionId: "acp-session-1",
          authMethod: authenticated || null,
          ...(process.env.FAKE_ACP_MODELS ? { models: { availableModels: AGY_MODELS, currentModelId: currentModel } } : {}),
        },
      });
      break;
    case "session/set_model": {
      const modelId = String(params.modelId ?? "");
      // A slow switch, for an interrupt to land in.
      if (process.env.FAKE_ACP_SLOW_SET_MODEL) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_SLOW_SET_MODEL)));
      if (!AGY_MODELS.some((m) => m.modelId === modelId)) {
        send({ id, error: { code: -32602, message: `unknown model ${modelId}` } });
        break;
      }
      currentModel = modelId;
      modelSwitches.push(modelId);
      send({ id, result: {} });
      break;
    }
    case "session/prompt": {
      cancelRequested = false;
      const prompt = (params.prompt as Array<{ type: string; text?: string }> | undefined)
        ?.find((b) => b.type === "text")?.text ?? "";
      const stopReason = await runTurn(String(params.sessionId ?? ""), prompt);
      send({
        id,
        result: {
          stopReason,
          // agy's shape: input excludes the cached reads, output includes the thinking.
          ...(process.env.FAKE_ACP_MODELS ? { usage: { inputTokens: 1200, outputTokens: 80, cachedReadTokens: 700, cachedWriteTokens: 0, thoughtTokens: 30, totalTokens: 1980 } } : {}),
        },
      });
      break;
    }
    case "session/cancel":
      cancelRequested = true;
      break;
    default:
      send({ id, error: { code: -32601, message: `fake-acp: unknown method ${method}` } });
      break;
  }
}

// Module scope (avoids global-script collisions with other fixtures under tsc).
export {};
