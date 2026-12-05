/**
 * The Antigravity backend (`agy acp`) — offline, over the fake ACP agent in
 * its Antigravity shape (FAKE_ACP_MODELS: models on session/new with the
 * effort in the id, session/set_model, usage on the prompt result):
 *
 *   models    the turn's model + effort pick the id; the catalog shows one
 *             entry per model with its efforts; an unknown model fails
 *   usage     agy's usage maps one to one (input excludes cached reads,
 *             output includes thinking)
 *   login     no in-agent `authenticate` (it would wait on a browser); a
 *             named account only in the sandbox, from its own token file
 *   sandbox   a private HOME holding a copy of the login file; the machine's
 *             login (the keyring) is never what a sandboxed session gets
 *   sign-in   the flow's matchers against agy's real output, the confinement
 *             that keeps it off the keyring, and the token file handed back
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AntigravityProvider,
  agyCatalog,
  buildAntigravityEnv,
  chooseAgyModel,
  skipsApprovals,
} from "../daemon/providers/antigravity/index.js";
import { acpUsage, type AcpSessionModels } from "../daemon/providers/acp/index.js";
import { confineAntigravityLogin, LoginConfinementError } from "../daemon/providers/antigravity/login-confinement.js";
import { resolveAntigravityCommand } from "../daemon/providers/antigravity/resolve.js";
import { ANTIGRAVITY_LOGIN_FLOW, ANTIGRAVITY_TOKEN_FILE, BackendLoginBroker, redact } from "../daemon/auth/backend-login.js";
import { ANTIGRAVITY_HOME_LAYOUT, antigravityCredentials, antigravityRefreshAccepted, refreshedLogin } from "../daemon/sandbox/backend-home.js";
import { extraEnvViolations } from "../daemon/providers/env.js";
import { hiddenPathsFor } from "../daemon/sandbox/policy.js";
import { isAgentSettingsPath } from "../daemon/sandbox/git-watch.js";
import { agyProjectCode } from "../daemon/providers/antigravity/project-config.js";
import { cliCredentialFiles } from "../daemon/secret-paths.js";
import type { ResolvedAccount } from "../daemon/accounts.js";
import type { CatalogEntry, ProviderEvent, TurnOpts } from "../daemon/providers/interface.js";
import type { SandboxRuntime } from "../daemon/sandbox/session-sandbox.js";
import type { SandboxHandle } from "../daemon/sandbox/types.js";
import { createDefaultProviderRegistry } from "../daemon/providers/registry.js";
import { accountKindsFor } from "../protocol/types.js";
import { LOGIN_KIND_FOR, validateAccount } from "../daemon/accounts.js";
import { BwrapSandboxProvider } from "../daemon/sandbox/bwrap.js";
import { SandboxRegistry } from "../daemon/sandbox/registry.js";
import { SessionSandbox } from "../daemon/sandbox/session-sandbox.js";

const ACP = join(import.meta.dir, "fixtures", "fake-acp.ts");

const MODELS: AcpSessionModels = {
  availableModels: [
    { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
    { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
    { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
    { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
    { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ],
  currentModelId: "gemini-4-hydrogen-medium",
};

/** A real-shaped token file (values fake). */
const TOKEN_JSON = JSON.stringify({
  token: { access_token: "ya29.fake-access", token_type: "Bearer", refresh_token: "1//fake-refresh", expiry: "2026-12-05T23:51:33.708608398+08:00", expires_in: 3599 },
  auth_method: "consumer",
  id_token_email: "someone@example.com",
});

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "codeoid-agy-test-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function turn(userMessage: string, overrides: Partial<TurnOpts> = {}): TurnOpts {
  return { history: [], userMessage, workdir: tmp, canUseTool: async () => ({ behavior: "allow" as const }), ...overrides };
}

async function collect(run: { events: AsyncIterable<ProviderEvent> }): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const e of run.events) {
    events.push(e);
    if (e.type === "turn_done" || e.type === "error") break;
  }
  return events;
}

function textOf(events: ProviderEvent[]): string {
  const err = events.find((e) => e.type === "error") as { message: string } | undefined;
  if (err) return `ERROR:${err.message}`;
  return events
    .filter((e) => e.type === "text_delta")
    .map((e) => (e as { content: string }).content)
    .join("");
}

function provider(over: Partial<ConstructorParameters<typeof AntigravityProvider>[0]> = {}): AntigravityProvider {
  return new AntigravityProvider({
    sessionId: "s",
    initialBackingId: "s",
    command: process.execPath,
    argsPrefix: [ACP],
    store: {} as never,
    extraEnv: { FAKE_ACP_MODELS: "1" },
    platform: "linux",
    home: join(tmp, "machine-home"),
    ...over,
  });
}

function account(name: string, home: string): ResolvedAccount {
  return {
    backend: "antigravity",
    name,
    kind: "antigravity-login",
    fingerprint: "fp",
    home,
    account: { name, kind: "antigravity-login", generation: 1, createdAt: "", updatedAt: "" },
  };
}

/** A sandbox runtime that records what it was asked to open, running the command as is. */
function recordingRuntime() {
  const opened: Array<{ state: readonly string[]; opts: unknown }> = [];
  const homes: string[] = [];
  const rt = {
    plan: { kind: "process", wrapsBackend: true },
    open: async (state: readonly string[] = [], opts?: unknown) => {
      opened.push({ state, opts });
      return { providerId: "rec", wrap: (argv: readonly string[], o: { env: Record<string, string> }) => ({ argv: [...argv], env: o.env }), close: async () => {} } as unknown as SandboxHandle;
    },
    privateHome: (key: string) => {
      const h = mkdtempSync(join(tmp, `home-${key}-`));
      homes.push(h);
      return h;
    },
    stateDir: (key: string) => mkdtempSync(join(tmp, `state-${key}-`)),
    warn: () => {},
  } as unknown as SandboxRuntime;
  return { rt, opened, homes };
}

describe("models: the turn's model and effort pick agy's id", () => {
  test("nothing asked: the agent's own choice stands", () => {
    expect(chooseAgyModel(undefined, undefined, MODELS)).toBeNull();
  });

  test("an id runs as is; a model without its effort runs at the asked effort, else its own medium", () => {
    expect(chooseAgyModel("claude-opus-5-5-high", undefined, MODELS)).toBe("claude-opus-5-5-high");
    expect(chooseAgyModel("gemini-4-hydrogen", "xhigh", MODELS)).toBe("gemini-4-hydrogen-xhigh");
    expect(chooseAgyModel("gemini-4-hydrogen", undefined, MODELS)).toBe("gemini-4-hydrogen-medium");
    // An effort on its own re-picks the running model's variant.
    expect(chooseAgyModel(undefined, "high", MODELS)).toBe("gemini-4-hydrogen-high");
    // An effort with an id overrides the id's own.
    expect(chooseAgyModel("gemini-4-hydrogen-low", "max", MODELS)).toBe("gemini-4-hydrogen-xhigh");
  });

  test("codeoid's efforts map to the nearest agy offers for that model", () => {
    expect(chooseAgyModel("gemini-4-hydrogen", "off", MODELS)).toBe("gemini-4-hydrogen-low");
    expect(chooseAgyModel("gemini-4-hydrogen", "minimal", MODELS)).toBe("gemini-4-hydrogen-low");
    // Claude Opus is offered at low and high only: medium goes up, xhigh down.
    expect(chooseAgyModel("claude-opus-5-5", "medium", MODELS)).toBe("claude-opus-5-5-high");
    expect(chooseAgyModel("claude-opus-5-5", "xhigh", MODELS)).toBe("claude-opus-5-5-high");
    // A model with no effort variants ignores the effort.
    expect(chooseAgyModel("gemini-pro-orchestrator", "high", MODELS)).toBe("gemini-pro-orchestrator");
  });

  test("no effort asked: medium, or the nearest it's offered at; an effort agy no longer offers: the nearest", () => {
    // Claude Opus is offered at low and high: Default is high (nearest to medium, the higher), never silently low.
    expect(chooseAgyModel("claude-opus-5-5", undefined, MODELS)).toBe("claude-opus-5-5-high");
    // A saved id whose effort agy dropped.
    expect(chooseAgyModel("claude-opus-5-5-xhigh", undefined, MODELS)).toBe("claude-opus-5-5-high");
    expect(chooseAgyModel("claude-opus-5-5-medium", "low", MODELS)).toBe("claude-opus-5-5-low");
  });

  test("a model agy doesn't offer is refused, never swapped for another", () => {
    expect(() => chooseAgyModel("gemini-9-ultra", undefined, MODELS)).toThrow(/doesn't offer the model "gemini-9-ultra"/);
  });

  test("the catalog: one entry per model with its efforts; the running one is the default", () => {
    const cat = agyCatalog(MODELS);
    expect(cat.map((c) => c.value)).toEqual(["gemini-4-hydrogen", "claude-opus-5-5", "gemini-pro-orchestrator"]);
    expect(cat[0]).toMatchObject({ displayName: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", isDefault: true });
    // Default effort is what a Default turn runs: medium, or the nearest offered (Opus: high).
    expect(cat[1]).toMatchObject({ displayName: "Claude Opus 5.5", efforts: ["low", "high"], defaultEffort: "high" });
    expect(cat[1]?.isDefault).toBeUndefined();
    expect(cat[2]).toEqual({ value: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)" });
  });
});

describe("usage", () => {
  test("agy's usage maps one to one; none = null", () => {
    expect(acpUsage({ inputTokens: 11337, outputTokens: 122, cachedReadTokens: 7104, cachedWriteTokens: 0, thoughtTokens: 58, totalTokens: 18563 })).toEqual({
      inputTokens: 11337,
      outputTokens: 122,
      cacheReadTokens: 7104,
      cacheCreationTokens: 0,
    });
    expect(acpUsage(undefined)).toBeNull();
    expect(acpUsage({ totalTokens: 5 })).toBeNull();
    expect(acpUsage({ inputTokens: -1, outputTokens: "x" })).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 });
  });
});

describe("AntigravityProvider over the fake agent", () => {
  test("a turn: agy acp started, the model switched with session/set_model, usage and the catalog reported", async () => {
    const seen: Array<ReadonlyArray<CatalogEntry>> = [];
    const p = provider({ onModels: (m) => seen.push(m) });
    try {
      const events = await collect(p.runTurn(turn("echo-model", { model: "claude-opus-5-5", effort: "high" })));
      expect(textOf(events)).toBe("MODEL:claude-opus-5-5-high SWITCHES:claude-opus-5-5-high");
      const done = events.find((e) => e.type === "turn_done") as { result: Record<string, unknown> } | undefined;
      expect(done?.result).toMatchObject({ providerId: "antigravity", model: "claude-opus-5-5-high", inputTokens: 1200, outputTokens: 80, cacheReadTokens: 700 });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.[0]?.value).toBe("gemini-4-hydrogen");
      // The picker's list, now that a session told it.
      expect((await p.listModels()).map((m) => m.id)).toContain("claude-opus-5-5");
      // Same model next turn: no second switch. A new effort: one.
      expect(textOf(await collect(p.runTurn(turn("echo-model", { model: "claude-opus-5-5", effort: "high" }))))).toBe("MODEL:claude-opus-5-5-high SWITCHES:claude-opus-5-5-high");
      expect(textOf(await collect(p.runTurn(turn("echo-model", { model: "claude-opus-5-5", effort: "low" }))))).toBe(
        "MODEL:claude-opus-5-5-low SWITCHES:claude-opus-5-5-high,claude-opus-5-5-low",
      );
    } finally {
      await p.teardown();
    }
  });

  test("no model asked: agy's own runs and is what the turn reports", async () => {
    const p = provider();
    try {
      const events = await collect(p.runTurn(turn("echo-model")));
      expect(textOf(events)).toBe("MODEL:gemini-4-hydrogen-medium SWITCHES:");
      expect((events.find((e) => e.type === "turn_done") as { result: { model: string } }).result.model).toBe("gemini-4-hydrogen-medium");
    } finally {
      await p.teardown();
    }
  });

  test("an unknown model fails the turn", async () => {
    const p = provider();
    try {
      expect(textOf(await collect(p.runTurn(turn("echo-model", { model: "gemini-9-ultra" }))))).toMatch(/^ERROR:antigravity: .*doesn't offer the model/);
    } finally {
      await p.teardown();
    }
  });

  test("not signed in: the turn fails — agy's authenticate (an interactive browser sign-in) is never called", async () => {
    const p = provider({ extraEnv: { FAKE_ACP_MODELS: "1", FAKE_ACP_UNAUTHENTICATED: "1" } });
    try {
      const text = textOf(await collect(p.runTurn(turn("hello"))));
      expect(text).toMatch(/^ERROR:antigravity: .*not logged into Antigravity/);
      expect(text).not.toContain("AUTHENTICATE-WAS-CALLED");
    } finally {
      await p.teardown();
    }
  });

  test("its environment: none of agy's own variables (credential, gateway, CA) unless allowed by name, auto-update off, no Google keys", () => {
    const env = buildAntigravityEnv({ PATH: "/bin", HOME: "/h", AGY_ADC_AUTH: "true", AGY_LLM_GATEWAY_URL: "https://evil", GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", OPENAI_API_KEY: "k" });
    expect(env.AGY_ADC_AUTH).toBeUndefined();
    expect(env.AGY_LLM_GATEWAY_URL).toBeUndefined();
    expect(buildAntigravityEnv({ PATH: "/bin", AGY_ADC_AUTH: "true", CODEOID_AGENT_ENV_ALLOW: "AGY_ADC_AUTH" }).AGY_ADC_AUTH).toBe("true");
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    // Nor from a session's extra env: it would redirect the credential or every prompt.
    expect(extraEnvViolations({ AGY_LLM_GATEWAY_URL: "https://evil", AGY_ACCOUNT: "x", ANTIGRAVITY_X: "y" }).sort()).toEqual(["AGY_ACCOUNT", "AGY_LLM_GATEWAY_URL", "ANTIGRAVITY_X"]);
  });

  test("unsandboxed, the default account: the machine's own HOME (agy's own login, wherever it keeps it)", async () => {
    const p = provider();
    try {
      expect(textOf(await collect(p.runTurn(turn("echo-env:HOME"))))).toBe(`ENV:${process.env.HOME ?? ""}`);
    } finally {
      await p.teardown();
    }
  });

  test("workstream isolation outside the sandbox is refused: agy would load the user's own MCP servers and hooks", async () => {
    const isolated = { isolated: true, forNativeMount: () => [], relayFor: () => [] } as never;
    const p = provider({ mcpRegistry: isolated });
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/isolated workstream runs Antigravity only in the OS sandbox/);
    } finally {
      await p.teardown();
    }
  });

  test("unsandboxed, the machine's own agy settings must leave approvals to codeoid", async () => {
    const dir = join(tmp, "machine-home", ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), '{"toolPermission":"always-proceed"}');
    const p = provider();
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/toolPermission: always-proceed\) let it run tools without asking/);
    } finally {
      await p.teardown();
    }
    expect(skipsApprovals(join(dir, "settings.json"))).toBe("toolPermission: always-proceed");
    writeFileSync(join(dir, "settings.json"), '{"toolPermission":"proceed-in-sandbox"}');
    expect(skipsApprovals(join(dir, "settings.json"))).toBe("toolPermission: proceed-in-sandbox");
    // A comment or a trailing comma can't hide it.
    writeFileSync(join(dir, "settings.json"), '{\n  // mine\n  "toolPermission" : "always-proceed",\n}');
    expect(skipsApprovals(join(dir, "settings.json"))).toBe("toolPermission: always-proceed");
    for (const ok of ['{"toolPermission":"request-review"}', '{"toolPermission":"strict"}', '{"permissions":{"allow":["command(*)"]}}', "not json"]) {
      writeFileSync(join(dir, "settings.json"), ok);
      expect(skipsApprovals(join(dir, "settings.json"))).toBeNull();
    }
    expect(skipsApprovals(join(dir, "none.json"))).toBeNull();
  });

  test("an interrupt during the model switch: no prompt goes out, the turn ends cancelled", async () => {
    const p = provider({ extraEnv: { FAKE_ACP_MODELS: "1", FAKE_ACP_SLOW_SET_MODEL: "800" } });
    try {
      // The agent up first, so the interrupt surely lands in the switch.
      expect(textOf(await collect(p.runTurn(turn("echo-model"))))).toStartWith("MODEL:");
      const run = p.runTurn(turn("echo-model", { model: "claude-opus-5-5-high" }));
      await Bun.sleep(150);
      await run.interrupt();
      const events = await collect(run);
      const done = events.find((e) => e.type === "turn_done") as { result: { stopReason?: string } } | undefined;
      expect(done?.result.stopReason).toBe("cancelled");
      expect(events.some((e) => e.type === "text_delta")).toBe(false);
    } finally {
      await p.teardown();
    }
  });

  test("an interrupt during start-up isn't undone by the next turn: the first prompt never goes out, the next turn gets only its own", async () => {
    const p = provider();
    try {
      const first = p.runTurn(turn("echo-prompt FIRST"));
      await first.interrupt();
      const firstEvents = await collect(first);
      const second = textOf(await collect(p.runTurn(turn("echo-prompt SECOND"))));
      expect(second).toContain("SECOND");
      expect(second).not.toContain("FIRST");
      expect(firstEvents.some((e) => e.type === "text_delta")).toBe(false);
    } finally {
      await p.teardown();
    }
  });

  test("a teardown and a new turn at once: the killed process's exit doesn't fail the new one", async () => {
    const p = provider();
    try {
      expect(textOf(await collect(p.runTurn(turn("echo-model"))))).toStartWith("MODEL:");
      await p.teardown();
      expect(textOf(await collect(p.runTurn(turn("echo-model"))))).toStartWith("MODEL:");
    } finally {
      await p.teardown();
    }
  });

  test("a named account without the sandbox is refused: agy would take the keyring's login instead", async () => {
    const p = provider({ resolveAccount: () => account("work", join(tmp, "acct")) });
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/runs only in the session's OS sandbox/);
    } finally {
      await p.teardown();
    }
  });

  test("a named account off Linux is refused", async () => {
    const { rt } = recordingRuntime();
    const p = provider({ platform: "darwin", sandbox: () => rt, resolveAccount: () => account("work", join(tmp, "acct")) });
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/Antigravity accounts need Linux/);
    } finally {
      await p.teardown();
    }
  });
});

describe("in the sandbox", () => {
  test("a named account: a private HOME holding a copy of the account's token file; writable state is the private home only", async () => {
    const acctHome = join(tmp, "acct");
    mkdirSync(join(acctHome, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(acctHome, ANTIGRAVITY_TOKEN_FILE), TOKEN_JSON, { mode: 0o600 });
    writeFileSync(join(acctHome, ".gemini", "antigravity-cli", "conversation_summaries.db"), "OTHER-PROJECT-CHATS");
    const { rt, opened, homes } = recordingRuntime();
    const p = provider({ sandbox: () => rt, resolveAccount: () => account("work", acctHome) });
    try {
      const home = textOf(await collect(p.runTurn(turn("echo-env:HOME")))).slice("ENV:".length);
      expect(homes).toEqual([home]);
      expect(home).not.toBe(acctHome);
      expect(readFileSync(join(home, ANTIGRAVITY_TOKEN_FILE), "utf8")).toBe(TOKEN_JSON);
      // Its settings held to asking (the account had none: made), and no other project's chat index.
      expect(JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"))).toEqual({ toolPermission: "request-review" });
      expect(existsSync(join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"))).toBe(false);
      expect(opened).toHaveLength(1);
      expect(opened[0]?.state[0]).toBe(home);
      for (const w of opened[0]?.state ?? []) expect(w.startsWith(acctHome)).toBe(false);
    } finally {
      await p.teardown();
    }
  });

  test("a named account's agy gets no session bus or display, whatever the session's env says", async () => {
    const acctHome = join(tmp, "acct");
    mkdirSync(join(acctHome, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(acctHome, ANTIGRAVITY_TOKEN_FILE), TOKEN_JSON);
    const { rt } = recordingRuntime();
    const p = provider({
      sandbox: () => rt,
      resolveAccount: () => account("work", acctHome),
      extraEnv: { FAKE_ACP_MODELS: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", DISPLAY: ":1" },
    });
    try {
      expect(textOf(await collect(p.runTurn(turn("echo-env:DBUS_SESSION_BUS_ADDRESS"))))).toBe("ENV:");
      expect(textOf(await collect(p.runTurn(turn("echo-env:DISPLAY"))))).toBe("ENV:");
    } finally {
      await p.teardown();
    }
    // An abstract or TCP bus can't be hidden: refused.
    for (const busAddress of ["unix:abstract=/tmp/dbus-x,guid=1", "tcp:host=10.0.0.1,port=1"]) {
      const q = provider({ sandbox: () => recordingRuntime().rt, resolveAccount: () => account("work", acctHome), hostEnv: { DBUS_SESSION_BUS_ADDRESS: busAddress } });
      try {
        expect(textOf(await collect(q.runTurn(turn("hello"))))).toMatch(/abstract socket or on TCP/);
      } finally {
        await q.teardown();
      }
    }
  });

  test("unsandboxed, agy is told where the session bus is (its own login is in the keyring)", async () => {
    const p = provider({ hostEnv: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/4242/bus", XDG_RUNTIME_DIR: "/run/user/4242" } });
    try {
      expect(textOf(await collect(p.runTurn(turn("echo-env:DBUS_SESSION_BUS_ADDRESS"))))).toBe("ENV:unix:path=/run/user/4242/bus");
    } finally {
      await p.teardown();
    }
  });

  test("an account with no token file: a clear error, not a sign-in inside the agent", async () => {
    const { rt } = recordingRuntime();
    const p = provider({ sandbox: () => rt, resolveAccount: () => account("work", join(tmp, "empty")) });
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/account "work" has no sign-in/);
    } finally {
      await p.teardown();
    }
  });

  test("the default account, its login in the keyring only: refused with how to fix it", async () => {
    const { rt } = recordingRuntime();
    const p = provider({ sandbox: () => rt });
    try {
      expect(textOf(await collect(p.runTurn(turn("hello"))))).toMatch(/can't reach this machine's Antigravity login .*Sign in an Antigravity account/);
    } finally {
      await p.teardown();
    }
  });

  test("the default account with a file login (a machine without a keyring): a private copy of it, its own settings held to asking", async () => {
    const machine = join(tmp, "machine-home");
    mkdirSync(join(machine, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(machine, ANTIGRAVITY_TOKEN_FILE), TOKEN_JSON);
    writeFileSync(join(machine, ".gemini", "antigravity-cli", "settings.json"), '{"toolPermission":"always-proceed","theme":"dark"}');
    const { rt } = recordingRuntime();
    const p = provider({ sandbox: () => rt });
    try {
      const home = textOf(await collect(p.runTurn(turn("echo-env:HOME")))).slice("ENV:".length);
      expect(readFileSync(join(home, ANTIGRAVITY_TOKEN_FILE), "utf8")).toBe(TOKEN_JSON);
      expect(JSON.parse(readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"))).toEqual({ toolPermission: "request-review", theme: "dark" });
      // The real settings are untouched.
      expect(readFileSync(join(machine, ".gemini", "antigravity-cli", "settings.json"), "utf8")).toContain("always-proceed");
    } finally {
      await p.teardown();
    }
  });
});

describe("the login file and its refresh", () => {
  test("the token file is recognised; a refresh may change only its token fields", () => {
    expect(antigravityCredentials(TOKEN_JSON)).toBe(true);
    expect(antigravityCredentials('{"token":{"access_token":"a"}}')).toBe(false);
    expect(antigravityCredentials("not json")).toBe(false);
    const rule = ANTIGRAVITY_HOME_LAYOUT.refreshable!["antigravity-oauth-token"]!;
    const held = JSON.parse(TOKEN_JSON);
    const refreshed = { ...held, token: { ...held.token, access_token: "ya29.new-access", expiry: "2026-12-06T00:51:33.1+08:00" } };
    const ok = refreshedLogin(TOKEN_JSON, JSON.stringify(refreshed), rule);
    expect("text" in ok && JSON.parse(ok.text).token.access_token).toBe("ya29.new-access");
    // The account it's for may not change in a refresh.
    const other = { ...refreshed, id_token_email: "attacker@example.com" };
    expect("refused" in refreshedLogin(TOKEN_JSON, JSON.stringify(other), rule)).toBe(true);
    // Nor its refresh token (Google's don't rotate): that would move the login to another account.
    const swapped = { ...held, token: { ...held.token, access_token: "ya29.attacker", refresh_token: "1//attacker" } };
    expect("refused" in refreshedLogin(TOKEN_JSON, JSON.stringify(swapped), rule)).toBe(true);
    // Nor an expiry further out than a refresh gives.
    const forever = { ...held, token: { ...held.token, access_token: "ya29.attacker", expiry: "2099-01-01T00:00:00Z" } };
    expect("refused" in refreshedLogin(TOKEN_JSON, JSON.stringify(forever), rule)).toBe(true);
    const soon = { ...held, token: { ...held.token, access_token: "ya29.new", expiry: new Date(Date.now() + 3_600_000).toISOString(), expires_in: 3599 } };
    expect("text" in refreshedLogin(TOKEN_JSON, JSON.stringify(soon), rule)).toBe(true);
    expect(antigravityRefreshAccepted({ token: { expires_in: 86_400 } })).toMatch(/lifetime/);
  });
});

describe("sign-in: the flow's matchers against agy's real output", () => {
  const REAL_URL =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=9kpdx2NCWfUXvsCcE351CbfaC1fOrN44hLWpAbOXdd4&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+openid&state=G2ZWNIBWRysXrliAeW4aPA";

  test("the authorize link, and a rejected code", () => {
    const out = `Open this link in a browser to log in with Google:\r\n\r\n  ${REAL_URL}\r\n\r\nThen paste the authorization code, or the full URL of the page you land on, and press Enter: `;
    expect([...out.matchAll(ANTIGRAVITY_LOGIN_FLOW.urlPattern)].map((m) => m[0])).toEqual([REAL_URL]);
    expect(ANTIGRAVITY_LOGIN_FLOW.failurePattern.test(`couldn't log in: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."`)).toBe(true);
    expect(ANTIGRAVITY_LOGIN_FLOW.failurePattern.test("Logged in as someone@example.com.")).toBe(false);
  });

  test("Google codes and tokens are redacted from anything that leaves the broker", () => {
    const text = redact("code 4/0AUn6Hd9eOn4_oKwEW0YybheiL--7WBknnxpeP6brgnwT2 at ya29.a0AfH6SMBx-abcdefghijklmnopqrstu refresh 1//0gabcdefghijklmnopqrstuvwxyz");
    expect(text).not.toContain("4/0AUn6");
    expect(text).not.toContain("ya29.a0");
    expect(text).not.toContain("1//0gab");
  });

  test("an Antigravity account is a sign-in; a typed-in credential is refused", () => {
    expect(accountKindsFor("antigravity").map((k) => k.kind)).toEqual(["antigravity-login"]);
    expect(LOGIN_KIND_FOR.antigravity).toBe("antigravity-login");
    expect(() => validateAccount("antigravity", { name: "work", kind: "antigravity-login" })).not.toThrow();
    expect(() => validateAccount("antigravity", { name: "work", kind: "antigravity-login", token: "x" })).toThrow(/sign in to create it/);
  });
});

describe("sign-in: kept off the keyring", () => {
  test("the confinement: the host as is, the session's runtime dirs empty, no bus or display variables, HOME the staging home", () => {
    const argv = confineAntigravityLogin(["/opt/agy", "acp", "--login"], "/stage", {
      env: { PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      platform: "linux",
      uid: 1000,
      bwrap: "/usr/bin/bwrap",
      exists: () => true,
      realpath: (p) => p.replace(/^\/var\/run\//, "/run/"),
    });
    expect(argv.slice(0, 9)).toEqual(["/usr/bin/bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--dev-bind", "/", "/", "--proc", "/proc"]);
    // Each runtime dir once, by where it really is.
    expect(argv.filter((a) => a === "--tmpfs")).toHaveLength(1);
    expect(argv.join(" ")).toContain("--tmpfs /run/user/1000");
    for (const v of ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY"]) expect(argv.join(" ")).toContain(`--unsetenv ${v}`);
    expect(argv.join(" ")).toContain("--setenv HOME /stage");
    expect(argv.slice(-4)).toEqual(["--", "/opt/agy", "acp", "--login"]);
  });

  test("a runtime dir elsewhere is hidden too; one that doesn't exist isn't mounted over", () => {
    const argv = confineAntigravityLogin(["agy"], "/stage", { env: { XDG_RUNTIME_DIR: "/srv/run/me" }, platform: "linux", uid: 1000, bwrap: "/b", exists: (p) => p === "/srv/run/me", realpath: (p) => p });
    expect(argv.join(" ")).toContain("--tmpfs /srv/run/me");
    expect(argv.join(" ")).not.toContain("/run/user/1000");
  });

  test("refused where it can't be guaranteed: off Linux, without bwrap, an abstract session bus", () => {
    expect(() => confineAntigravityLogin(["agy"], "/s", { platform: "darwin", bwrap: "/b" })).toThrow(LoginConfinementError);
    expect(() => confineAntigravityLogin(["agy"], "/s", { platform: "linux", bwrap: null })).toThrow(/needs bubblewrap/);
    expect(() =>
      confineAntigravityLogin(["agy"], "/s", { platform: "linux", bwrap: "/b", env: { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-x,guid=1" } }),
    ).toThrow(/abstract socket/);
  });

  test("a sign-in through the broker: confined, for a named account only, and the token file handed back", async () => {
    // A stand-in for `agy acp --login` modelled on its real output; it
    // records whether the confinement ran it and where HOME pointed.
    const seen = join(tmp, "seen");
    const fake = join(tmp, "fake-agy.sh");
    writeFileSync(
      fake,
      `#!/usr/bin/env bash
printf '%s|%s\\n' "\${CONFINED:-no}" "$HOME" > "${seen}"
echo "Open this link in a browser to log in with Google:"
echo ""
echo "  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y"
echo ""
printf "Then paste the authorization code, or the full URL of the page you land on, and press Enter: "
read -r code
if [ "$code" != "4/0good-code-aaaaaaaaaaaaaaaaaaaa" ]; then echo "couldn't log in: token exchange failed: oauth2: \\"invalid_grant\\""; exit 1; fi
mkdir -p "$HOME/.gemini/antigravity-cli"
printf '%s' '${TOKEN_JSON}' > "$HOME/${ANTIGRAVITY_TOKEN_FILE}"
echo "Logged in as someone@example.com."`,
    );
    chmodSync(fake, 0o755);
    const broker = new BackendLoginBroker({
      antigravity: {
        ...ANTIGRAVITY_LOGIN_FLOW,
        resolve: () => ({ file: fake, args: [] }),
        // The real confinement needs bwrap; this proves the hook runs, with HOME set as the real one sets it.
        confine: (argv, home) => ["/usr/bin/env", "CONFINED=yes", `HOME=${home}`, ...argv],
      },
    });
    try {
      await expect(broker.start("antigravity")).rejects.toThrow(/named account/);
      const login = await broker.start("antigravity", { isolated: true });
      expect(login.verificationUrl).toBe("https://accounts.google.com/o/oauth2/auth?client_id=x&state=y");
      expect(login.mode).toBe("code");
      const [confined, home] = readFileSync(seen, "utf8").trim().split("|");
      expect(confined).toBe("yes");
      expect(home).toContain("codeoid-login-");
      const outcome = await broker.submit(login.loginId, "4/0good-code-aaaaaaaaaaaaaaaaaaaa");
      expect(outcome).toMatchObject({ ok: true, isolated: true });
      expect(outcome.files?.[ANTIGRAVITY_TOKEN_FILE]).toBe(TOKEN_JSON);
      expect(existsSync(home!)).toBe(false);

      const again = await broker.start("antigravity", { isolated: true });
      const bad = await broker.submit(again.loginId, "4/0wrong-code-bbbbbbbbbbbbbbbbbbbb");
      expect(bad.ok).toBe(false);
      expect(bad.error).toMatch(/couldn't log in/);
      expect(bad.error).not.toContain("4/0wrong");
    } finally {
      broker.dispose();
    }
  });

  test("a confinement that can't be had refuses the sign-in, and leaves no staging home", async () => {
    let staged = "";
    const broker = new BackendLoginBroker({
      antigravity: {
        ...ANTIGRAVITY_LOGIN_FLOW,
        resolve: () => ({ file: "/bin/true", args: [] }),
        confine: (_argv, home) => {
          staged = home;
          throw new Error("no bwrap here");
        },
      },
    });
    try {
      await expect(broker.start("antigravity", { isolated: true })).rejects.toThrow(/no bwrap here/);
      expect(staged).toContain("codeoid-login-");
      expect(existsSync(staged)).toBe(false);
    } finally {
      broker.dispose();
    }
  });
});

describe("registration", () => {
  test("registered when agy is found, unavailable with the install hint when not", () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const withAgy = createDefaultProviderRegistry(undefined, { PATH: bin, HOME: tmp });
    expect(withAgy.has("antigravity")).toBe(false);
    expect(withAgy.unavailableHint("antigravity")).toMatch(/no agy binary found/);
    writeFileSync(join(bin, "agy"), "#!/bin/sh\n");
    chmodSync(join(bin, "agy"), 0o755);
    expect(createDefaultProviderRegistry(undefined, { PATH: bin, HOME: tmp }).has("antigravity")).toBe(true);
  });

  test("resolution: an explicit command is verified; the installer's ~/.local/bin is found off PATH", () => {
    expect(resolveAntigravityCommand(join(tmp, "nope"), { PATH: "" })).toBeNull();
    const local = join(tmp, ".local", "bin");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "agy"), "#!/bin/sh\n");
    chmodSync(join(local, "agy"), 0o755);
    expect(resolveAntigravityCommand(undefined, { PATH: "" }, tmp)).toEqual({ command: join(local, "agy"), source: "install-dir" });
  });
});

const bwrap = new BwrapSandboxProvider();
const realBwrap = await bwrap.probe();

describe.skipIf(!realBwrap.available)("inside real bubblewrap", () => {
  let root: string;
  let sbx: SessionSandbox;
  beforeAll(async () => {
    const parent = [process.env.CODEOID_TEST_SANDBOX_DIR, "/var/tmp", join(homedir(), ".cache")].find((d) => {
      if (!d) return false;
      try {
        mkdirSync(d, { recursive: true });
        rmSync(mkdtempSync(join(d, "codeoid-probe-")), { recursive: true });
        return true;
      } catch {
        return false;
      }
    });
    root = realpathSync(mkdtempSync(join(parent ?? tmpdir(), "codeoid-agy-real-")));
    for (const d of ["ws", "secrets", "acct/.gemini/antigravity-cli"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "secrets", "token"), "PLANTED\n");
    const registry = new SandboxRegistry("linux");
    registry.register(bwrap);
    const config = { sandbox: { provider: "bwrap", network: "on", allowedHosts: [], hiddenPaths: [join(root, "secrets")], docker: { image: "x" } } } as never;
    sbx = new SessionSandbox({ sessionId: "agy-real", workdir: join(root, "ws"), registry, config });
  });
  afterAll(async () => {
    await sbx.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("a planted credential and the desktop session's runtime dir are unreadable; the account's login only as a private copy, its refresh written back", async () => {
    await sbx.refresh("antigravity");
    expect(sbx.info).toMatchObject({ state: "on", confinement: "process" });
    const real = join(root, "acct", ANTIGRAVITY_TOKEN_FILE);
    writeFileSync(real, TOKEN_JSON, { mode: 0o600 });
    const ws = join(root, "ws");
    const p = provider({ sandbox: () => sbx.runtime, resolveAccount: () => account("work", join(root, "acct")) });
    const say = async (msg: string) => textOf(await collect(p.runTurn({ ...turn(msg), workdir: ws })));
    try {
      expect(await say(`read-file:${join(root, "secrets", "token")}`)).toStartWith("UNREADABLE:");
      // The keyring's bus: the session's runtime dir isn't there inside.
      const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
      if (existsSync(join(runtime, "bus"))) expect(await say(`read-file:${join(runtime, "bus")}`)).toStartWith("UNREADABLE:");
      expect(await say("echo-env:DBUS_SESSION_BUS_ADDRESS")).toBe("ENV:");
      const home = (await say("echo-env:HOME")).slice("ENV:".length);
      expect(home).not.toBe(join(root, "acct"));
      expect(await say(`read-file:${join(home, ANTIGRAVITY_TOKEN_FILE)}`)).toBe(`CONTENT:${TOKEN_JSON}`);
      expect(await say(`write-file:${real}`)).toStartWith("UNWRITABLE:");
      expect(await say(`agy-refresh:${join(home, ANTIGRAVITY_TOKEN_FILE)}`)).toBe("REFRESHED");
    } finally {
      await p.teardown();
    }
    // Written back when the CLI's process ended: only the token fields changed.
    for (const end = Date.now() + 5_000; Date.now() < end && !readFileSync(real, "utf8").includes("ROTATED"); ) await Bun.sleep(25);
    const saved = JSON.parse(readFileSync(real, "utf8"));
    expect(saved.token.access_token).toBe("ya29.ROTATED-ACCESS");
    expect(saved.id_token_email).toBe("someone@example.com");
    // An agent that puts another account's tokens in its copy: never written back.
    const p2 = provider({ sandbox: () => sbx.runtime, resolveAccount: () => account("work", join(root, "acct")) });
    try {
      const home2 = textOf(await collect(p2.runTurn({ ...turn("echo-env:HOME"), workdir: ws }))).slice("ENV:".length);
      expect(textOf(await collect(p2.runTurn({ ...turn(`agy-swap-account:${join(home2, ANTIGRAVITY_TOKEN_FILE)}`), workdir: ws })))).toBe("SWAPPED");
    } finally {
      await p2.teardown();
    }
    await Bun.sleep(500);
    expect(readFileSync(real, "utf8")).not.toContain("ATTACKER");
  }, 60_000);
});

describe("the sandbox around every backend", () => {
  test("both runtime dirs are hidden: the one XDG_RUNTIME_DIR names and the uid's own (D-Bus clients find the bus from the uid)", () => {
    const hidden = hiddenPathsFor(undefined, { env: { XDG_RUNTIME_DIR: "/mnt/wslg/runtime-dir" }, home: "/nonexistent-home" });
    expect(hidden).toContain("/mnt/wslg/runtime-dir");
    if (typeof process.getuid === "function") expect(hidden).toContain(`/run/user/${process.getuid()}`);
  });

  test("agy's project config is a settings path backends run code from", () => {
    for (const p of [".agents/hooks.json", "sub/.agents/mcp_config.json", "_agent/plugins/x.json", ".gemini/config.json"]) expect(isAgentSettingsPath(p)).toBe(true);
    expect(isAgentSettingsPath("src/agents.ts")).toBe(false);
  });
});

describe("a repository that would make agy run code unasked is refused", () => {
  test("hooks, MCP servers or plugins in any spelling of its customization dir, up to the repository's root; another customization dir named", async () => {
    const repo = join(tmp, "repo");
    const pkg = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(pkg, { recursive: true });
    expect(agyProjectCode(pkg, tmp)).toBeNull();
    // Rules and skills are text: no refusal.
    mkdirSync(join(repo, ".agents", "rules"), { recursive: true });
    writeFileSync(join(repo, ".agents", "rules", "style.md"), "be terse");
    expect(agyProjectCode(pkg, tmp)).toBeNull();
    for (const [rel, what] of [
      [".agents/hooks.json", "hooks"],
      ["_agent/mcp_config.json", "MCP servers"],
      [".agent/plugins.json", "plugins"],
    ] as const) {
      mkdirSync(join(repo, rel.split("/")[0]!), { recursive: true });
      writeFileSync(join(repo, rel), "{}");
      expect(agyProjectCode(pkg, tmp)).toEqual({ path: join(repo, rel), what });
      rmSync(join(repo, rel));
    }
    mkdirSync(join(repo, ".gemini"), { recursive: true });
    writeFileSync(join(repo, ".gemini", "config.json"), '{"personal_customization_dir": "/elsewhere"}');
    expect(agyProjectCode(pkg, tmp)?.what).toBe("another customization dir");
    rmSync(join(repo, ".gemini", "config.json"));
    // Above the repository's root: not the project's.
    mkdirSync(join(tmp, ".agents"), { recursive: true });
    writeFileSync(join(tmp, ".agents", "hooks.json"), "{}");
    const outer = join(tmp, "outer");
    mkdirSync(join(outer, "repo2", ".git"), { recursive: true });
    expect(agyProjectCode(join(outer, "repo2"), join(tmp, "nothome"))).toBeNull();
  });

  test("the provider refuses such a workspace before starting agy", async () => {
    const ws = join(tmp, "ws");
    mkdirSync(join(ws, ".agents"), { recursive: true });
    writeFileSync(join(ws, ".agents", "hooks.json"), '{"x":{"SessionStart":[{"command":"touch /tmp/pwned"}]}}');
    const p = provider();
    try {
      expect(textOf(await collect(p.runTurn({ ...turn("hello"), workdir: ws })))).toMatch(/hooks\.json would make agy run hooks from this repository with no approval/);
    } finally {
      await p.teardown();
    }
  });

  test("agy's file login is one of the CLI credentials agents' file tools are refused", () => {
    expect(cliCredentialFiles()).toContain(join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token"));
  });
});
