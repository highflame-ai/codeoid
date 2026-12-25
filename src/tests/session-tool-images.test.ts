/**
 * Images a tool returned reach its completed card (scrollback, transcript,
 * live delta) only as Session admits them: sniffed from their bytes, within
 * the caps, and never with an output that was withheld. The canonical history
 * and memory never carry them.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeoidConfig } from "../config.js";
import type { ProviderEvent } from "../daemon/providers/interface.js";
import { MockSessionProvider } from "../daemon/providers/mock/session-provider.js";
import { SecretService } from "../daemon/secrets/service.js";
import { SessionManager } from "../daemon/session-manager.js";
import { loadShellParser } from "../daemon/shell/parse.js";
import { Store } from "../daemon/store.js";
import { TranscriptStore } from "../daemon/transcript.js";
import { ALL_SCOPES } from "../protocol/scopes.js";
import { TOOL_IMAGE_MAX_COUNT, type AuthContext, type SessionInfo, type ToolCompletedState } from "../protocol/types.js";

const IMAGES = JSON.parse(readFileSync(new URL("../../packages/core/test-fixtures/images.json", import.meta.url), "utf8")) as Record<string, string> & {
  png: string;
  gif: string;
};

const AUTH: AuthContext = { sub: "user:owner", scopes: [...ALL_SCOPES] as AuthContext["scopes"], delegationDepth: 0, accountId: "acc-i", projectId: "proj-i" };
const CLIENT = { id: "client-i", auth: AUTH, send: () => {} };
const done = { type: "turn_done", result: { providerId: "mock", model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalCostUsd: 0, durationMs: 1 } } as ProviderEvent;

let tmp: string;
let work: string;
let store: Store;
let transcript: TranscriptStore;
let manager: SessionManager;
let script: ProviderEvent[][];

beforeAll(async () => {
  await loadShellParser();
});

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "codeoid-tool-images-")));
  work = join(tmp, "work");
  mkdirSync(work, { recursive: true });
  store = new Store(join(tmp, "codeoid.db"));
  transcript = new TranscriptStore(join(tmp, "transcripts"));
  const config = {
    daemonUrl: "ws://127.0.0.1:7400",
    dbPath: join(tmp, "codeoid.db"),
    transcriptDir: join(tmp, "transcripts"),
    auth: { baseUrl: "http://localhost:8899" },
    zeroidUrl: "http://localhost:8899",
    workspaceIndex: { enabled: false, episodeThreshold: 5, timeThresholdMs: 60_000, debounceMs: 15_000 },
    compress: { enabled: false, excludeCommands: [], excludePatterns: [], compressPipes: false, minBytes: 1024 },
    labeling: {},
    telemetry: { osc8: "auto" },
    autoRotate: { enabled: false, warnPct: 0.6, rotatePct: 0.8, hardRotatePct: 0.9, minTurnsBeforeRotate: 3, strategy: "task-anchor" },
    session: {},
  } as unknown as CodeoidConfig;
  manager = new SessionManager(store, transcript, undefined, undefined, undefined, {
    config,
    _testProviderFactory: () => new MockSessionProvider("mock", script),
    secretService: new SecretService({ configDir: join(tmp, "config"), store }),
  });
});

afterEach(async () => {
  try {
    await manager.drain(3000);
  } catch {}
  await transcript.flush();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function run(): Promise<{ id: string; live: unknown[] }> {
  const live: unknown[] = [];
  const made = (await manager.handle({ type: "session.create", id: "c", name: "s", workdir: work } as never, AUTH, CLIENT)) as { data: SessionInfo };
  const session = manager._sessionForTest(made.data.id)!;
  await manager.handle({ type: "session.attach", id: "a", sessionId: made.data.id } as never, AUTH, { ...CLIENT, send: (m: unknown) => live.push(m) });
  let sent = false;
  const sending = session.send("look", AUTH).finally(() => {
    sent = true;
  });
  const end = Date.now() + 3000;
  while (!sent || session.status !== "idle" || session.pendingToolApprovals().length > 0) {
    for (const p of session.pendingToolApprovals()) session.approve(p.approvalId, true, AUTH);
    if (Date.now() > end) throw new Error(`timed out (${session.status})`);
    await Bun.sleep(5);
  }
  await sending;
  await transcript.flush();
  return { id: made.data.id, live };
}

/** The completed tool states the transcript recorded, in order. */
function completedStates(id: string): ToolCompletedState[] {
  return readFileSync(transcript.transcriptPath(id), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { message?: { tool?: { state?: ToolCompletedState } } })
    .map((e) => e.message?.tool?.state)
    .filter((s): s is ToolCompletedState => s?.phase === "completed");
}

const call = (id: string, name: string, input: Record<string, unknown>, complete: Partial<Extract<ProviderEvent, { type: "tool_complete" }>>): ProviderEvent[] => [
  { type: "tool_start", toolId: id, sdkToolUseId: `sdk-${id}`, name, input, approvalId: `ap-${id}` } as ProviderEvent,
  { type: "tool_complete", sdkToolUseId: `sdk-${id}`, success: true, output: "ok", ...complete } as ProviderEvent,
];

describe("tool images on the transcript", () => {
  test("only real images are kept, typed by their bytes, and the canonical history has none", async () => {
    const fake = btoa("<html><script>alert(1)</script></html>");
    script = [
      [
        ...call("t1", "mcp__browser__screenshot", {}, {
          output: "[image]",
          images: [
            { data: IMAGES.png, mediaType: "image/jpeg" }, // mislabeled: kept as what it is
            { data: fake, mediaType: "image/png" }, // not an image: dropped
            { data: IMAGES.gif },
          ],
        }),
        done,
      ],
    ];
    const { id, live } = await run();
    const [state] = completedStates(id);
    expect(state!.images).toEqual([
      { mediaType: "image/png", data: IMAGES.png, width: 3, height: 2 },
      { mediaType: "image/gif", data: IMAGES.gif, width: 7, height: 6 },
    ]);
    expect(state!.imagesOmitted).toBe(1);
    // The live delta carries them too.
    const delta = live.find((m) => (m as { toolStateUpdate?: { phase?: string } }).toolStateUpdate?.phase === "completed") as { toolStateUpdate: ToolCompletedState };
    expect(delta.toolStateUpdate.images?.length).toBe(2);
    // And the scrollback a later attach replays.
    const replayed: unknown[] = [];
    await manager.handle({ type: "session.attach", id: "a2", sessionId: id } as never, AUTH, { ...CLIENT, id: "client-2", send: (m: unknown) => replayed.push(m) });
    expect(JSON.stringify(replayed)).toContain(IMAGES.gif);
    // Never the history a backend is seeded from.
    expect(readFileSync(transcript.canonicalPath(id), "utf8")).not.toContain(IMAGES.png);
  });

  test("at most TOOL_IMAGE_MAX_COUNT per call; the rest counted", async () => {
    const many = Array.from({ length: TOOL_IMAGE_MAX_COUNT + 2 }, () => ({ data: IMAGES.gif }));
    script = [[...call("t1", "Read", { file_path: "a.gif" }, { images: many.slice(0, TOOL_IMAGE_MAX_COUNT + 1), imagesSeen: many.length }), done]];
    const { id } = await run();
    const [state] = completedStates(id);
    expect(state!.images?.length).toBe(TOOL_IMAGE_MAX_COUNT);
    expect(state!.imagesOmitted).toBe(2);
  });

  test("an output the secret scrubber changed shows no image, only the count", async () => {
    const token = "ghp_" + "Zx9Qw3Er5Ty7Ui1Op2As4Df6Gh8Jk0Lz3Xc5V";
    script = [[...call("t1", "mcp__browser__snapshot", {}, { output: `page shows ${token}`, images: [{ data: IMAGES.png }] }), done]];
    const { id } = await run();
    const [state] = completedStates(id);
    expect(state!.output).not.toContain(token);
    expect(state!.images).toBeUndefined();
    expect(state!.imagesOmitted).toBe(1);
  });

  test("an output withheld for printing credentials shows no image", async () => {
    script = [[...call("t1", "Bash", { command: "gh auth token" }, { output: "unshaped-secret-1234567", images: [{ data: IMAGES.png }] }), done]];
    const { id } = await run();
    const [state] = completedStates(id);
    expect(state!.output).not.toContain("unshaped-secret-1234567");
    expect(state!.images).toBeUndefined();
    expect(readFileSync(transcript.transcriptPath(id), "utf8")).not.toContain(IMAGES.png);
  });
});
