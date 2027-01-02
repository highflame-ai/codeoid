/**
 * The satellite half of federation, as a daemon runs it: the machine identity
 * and its tokens, the link's rules (who may open one, plain ws:// only where a
 * private network carries it, renewal in place), and a hub's assignment run
 * through a REAL SessionManager and dispatcher on the satellite side.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeoidConfig } from "../config.js";
import { goalIdFromCreatedBy, orchestratorCreatedBy } from "../daemon/collaboration.js";
import { Dispatcher, type DispatcherHost } from "../daemon/dispatch.js";
import { FederationHub, linkAuthRefusal, type FederationLinkAuth, type SatelliteSocket } from "../daemon/federation/hub.js";
import { MachineTokenSource, machineExternalId, readTokenClaims } from "../daemon/federation/machine-token.js";
import { SatelliteHost, resultOfTask } from "../daemon/federation/satellite-host.js";
import { dialUrl, FederationSatellite, federationUrl, isPrivateHost, jwtExpMs } from "../daemon/federation/satellite.js";
import { HlcClock } from "../daemon/hlc.js";
import { MockSessionProvider } from "../daemon/providers/mock/session-provider.js";
import type { ProviderEvent } from "../daemon/providers/interface.js";
import { SessionManager } from "../daemon/session-manager.js";
import { Store, type DispatchEventRow, type DispatchTaskRow } from "../daemon/store.js";
import { TranscriptStore } from "../daemon/transcript.js";
import { ALL_SCOPES, SCOPES } from "../protocol/scopes.js";
import type { AuthContext, SessionStatus } from "../protocol/types.js";
import { FederationCliError, hubFederation, joinFederation, leaveFederation, normalizeHubUrl } from "../terminal/federation-cli.js";

const TENANT = { accountId: "acc", projectId: "proj" };
const LAPTOP_AUTH: FederationLinkAuth = { sub: "wimse://laptop", ...TENANT, trustLevel: "L1" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // best effort
    }
  }
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function until(cond: () => boolean, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** An unsigned JWT: what these units read is the claims, never the signature. */
function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "ES256" })}.${b64(claims)}.sig`;
}

function machineClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { sub: "wimse://laptop", account_id: "acc", project_id: "proj", exp: Math.floor(Date.now() / 1000) + 3600, scopes: ["fleet:replicate"], ...over };
}

/** A ZeroID token endpoint that answers each key with the claims it is given. */
function tokenEndpoint(byKey: Record<string, () => Record<string, unknown>>): { fetchImpl: typeof fetch; calls: Array<{ key: string; scope: string }> } {
  const calls: Array<{ key: string; scope: string }> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { api_key: string; scope: string };
    calls.push({ key: body.api_key, scope: body.scope });
    const claims = byKey[body.api_key];
    if (!claims) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 });
    return new Response(JSON.stringify({ access_token: jwt(claims()) }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("a satellite's upstream URL", () => {
  it("knows a private network's addresses and names from public ones", () => {
    for (const h of ["10.0.0.5", "192.168.1.9", "172.16.0.1", "172.31.255.1", "100.64.0.1", "100.101.102.103", "169.254.1.1", "127.0.0.1", "localhost", "hub", "hub.tailnet.ts.net", "nas.local", "box.internal", "[fd7a:115c:a1e0::1]", "fe80::1"]) {
      expect(isPrivateHost(h)).toBe(true);
    }
    for (const h of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.1.1", "hub.example.com", "ts.net.evil.com", "10.0.0.5.example.com", "2001:db8::1", "999.1.1.1", "1.2.3", ""]) {
      expect(isPrivateHost(h)).toBe(false);
    }
  });

  it("takes plain ws:// only to loopback, or to a private network when the owner opted in", () => {
    expect(federationUrl("https://hub.example.com").toString()).toBe("wss://hub.example.com/federation");
    expect(federationUrl("http://127.0.0.1:7400").toString()).toBe("ws://127.0.0.1:7400/federation");
    expect(() => federationUrl("http://100.101.102.103:7400")).toThrow(/allowInsecureUpstream/);
    expect(federationUrl("http://100.101.102.103:7400", true).toString()).toBe("ws://100.101.102.103:7400/federation");
    expect(federationUrl("ws://hub.tailnet.ts.net:7400", true).protocol).toBe("ws:");
    // The opt-in never reaches a public host.
    expect(() => federationUrl("http://hub.example.com", true)).toThrow(/https/);
    expect(() => federationUrl("http://8.8.8.8:7400", true)).toThrow(/https/);
  });
});

describe("where a plain link is dialled", () => {
  it("resolves a private hub's name and dials the address, never a public one a resolver hands back", async () => {
    const to = (addrs: string[]) => async () => addrs;
    expect((await dialUrl(new URL("ws://hub.tailnet.ts.net:7400/federation"), to(["100.101.102.103"]))).toString()).toBe("ws://100.101.102.103:7400/federation");
    expect((await dialUrl(new URL("ws://hub:7400/federation"), to(["fd7a:115c:a1e0::1"]))).host).toBe("[fd7a:115c:a1e0::1]:7400");
    await expect(dialUrl(new URL("ws://hub.lan:7400/federation"), to(["10.0.0.5", "8.8.8.8"]))).rejects.toThrow(/resolves to 8\.8\.8\.8/);
    await expect(dialUrl(new URL("ws://ai:7400/federation"), to([]))).rejects.toThrow(/did not resolve/);
    // TLS, an address and loopback are dialled as written.
    const never = async () => {
      throw new Error("not resolved");
    };
    expect((await dialUrl(new URL("wss://hub.example.com/federation"), never)).host).toBe("hub.example.com");
    expect((await dialUrl(new URL("ws://10.0.0.5:7400/federation"), never)).host).toBe("10.0.0.5:7400");
    expect((await dialUrl(new URL("ws://localhost:7400/federation"), never)).host).toBe("localhost:7400");
  });

  it("refuses a hub URL carrying a username or password", () => {
    expect(() => federationUrl("https://user:pw@hub.example.com")).toThrow(/username or password/);
  });
});

describe("who may open a satellite link", () => {
  it("takes a machine identity's token and refuses a person's, a delegated one, and one without the scope", () => {
    expect(linkAuthRefusal({ scopes: [SCOPES.FLEET_REPLICATE], delegationDepth: 0 })).toBeNull();
    expect(linkAuthRefusal({ scopes: [...ALL_SCOPES] })).toMatch(/Missing scope/);
    // An owner's key that was also granted the machine scope is still a person's.
    expect(linkAuthRefusal({ scopes: [...ALL_SCOPES, SCOPES.FLEET_REPLICATE] })).toMatch(/machine identity/);
    expect(linkAuthRefusal({ scopes: [SCOPES.FLEET_REPLICATE], delegationDepth: 1 })).toMatch(/delegated/);
    expect(linkAuthRefusal({ scopes: [SCOPES.FLEET_REPLICATE], delegatedBy: "wimse://someone" })).toMatch(/delegated/);
  });
});

describe("MachineTokenSource", () => {
  it("asks for fleet:replicate alone, reuses a token until close to expiry, and knows the link's tenant", async () => {
    let now = Date.now();
    let exp = Math.floor(now / 1000) + 600;
    const { fetchImpl, calls } = tokenEndpoint({ zid_sk_machine: () => machineClaims({ exp }) });
    const source = new MachineTokenSource({ zeroidUrl: "http://zeroid", machineKey: "zid_sk_machine", fetchImpl, now: () => now });
    expect(source.tenant).toBeNull();
    const first = await source.getToken();
    expect(calls).toEqual([{ key: "zid_sk_machine", scope: "fleet:replicate" }]);
    expect(source.tenant).toEqual(TENANT);
    expect(source.sub).toBe("wimse://laptop");
    expect(await source.getToken()).toBe(first);
    expect(calls).toHaveLength(1);
    // Two minutes from expiry: fetched again.
    now += 9 * 60_000;
    exp += 600;
    expect(await source.getToken()).not.toBe(first);
    expect(calls).toHaveLength(2);
  });

  it("refuses a person's key before any hub sees its token", async () => {
    const { fetchImpl } = tokenEndpoint({ zid_sk_owner: () => machineClaims({ scopes: ["fleet:replicate", "session:send"] }) });
    const source = new MachineTokenSource({ zeroidUrl: "http://zeroid", machineKey: "zid_sk_owner", fetchImpl });
    await expect(source.getToken()).rejects.toThrow(/not a machine identity's key/);
    expect(source.tenant).toBeNull();
  });

  it("refuses a key that comes to speak for another identity or tenant", async () => {
    let claims = machineClaims({ exp: Math.floor(Date.now() / 1000) + 60 });
    const { fetchImpl } = tokenEndpoint({ zid_sk_machine: () => claims });
    const source = new MachineTokenSource({ zeroidUrl: "http://zeroid", machineKey: "zid_sk_machine", fetchImpl });
    await source.getToken();
    claims = machineClaims({ account_id: "other", exp: Math.floor(Date.now() / 1000) + 3600 });
    await expect(source.getToken()).rejects.toThrow(/another identity or tenant/);
    expect(source.tenant).toEqual(TENANT);
  });

  it("reads a token's claims, and nothing from one without a tenant or expiry", () => {
    expect(readTokenClaims(jwt(machineClaims({ scopes: undefined, scope: "fleet:replicate" })))?.scopes).toEqual(["fleet:replicate"]);
    expect(readTokenClaims(jwt(machineClaims({ account_id: "" })))).toBeNull();
    expect(readTokenClaims(jwt(machineClaims({ exp: undefined })))).toBeNull();
    expect(readTokenClaims("not-a-token")).toBeNull();
    expect(jwtExpMs(jwt({ exp: 100 }))).toBe(100_000);
    expect(jwtExpMs("x.y.z")).toBeUndefined();
    expect(machineExternalId("Yash's MacBook")).toBe("codeoid-machine-yash-s-macbook");
  });
});

describe("codeoid federation join / hub / leave", () => {
  it("normalizes the hub URL and says how to reach a private hub without TLS", () => {
    expect(normalizeHubUrl("hub.example.com", false)).toBe("https://hub.example.com");
    expect(normalizeHubUrl("https://hub.example.com/some/path?x=1", false)).toBe("https://hub.example.com");
    expect(normalizeHubUrl("http://127.0.0.1:7400", false)).toBe("http://127.0.0.1:7400");
    expect(() => normalizeHubUrl("http://100.101.102.103:7400", false)).toThrow(/--insecure/);
    expect(normalizeHubUrl("http://100.101.102.103:7400", true)).toBe("http://100.101.102.103:7400");
    expect(() => normalizeHubUrl("http://hub.example.com", true)).toThrow(FederationCliError);
    expect(() => normalizeHubUrl("https://user:pw@hub.example.com", false)).toThrow(/username or password/);
    expect(() => normalizeHubUrl("ftp://hub.example.com", false)).toThrow(/https/);
  });

  it("keeps a stored machine identity on a second join, and proves the key before writing it", async () => {
    const { fetchImpl, calls } = tokenEndpoint({ zid_sk_machine: () => machineClaims() });
    const current = { machineId: "laptop", machineKey: "zid_sk_machine", staleGraceMs: 50_000 };
    const r = await joinFederation(current, { hubUrl: "https://hub.example.com" }, { zeroidUrl: "http://zeroid", fetchImpl });
    expect(r.identity).toBe("kept");
    expect(r.sub).toBe("wimse://laptop");
    expect(r.block).toEqual({ machineId: "laptop", machineKey: "zid_sk_machine", staleGraceMs: 50_000, role: "satellite", upstream: "https://hub.example.com", machineLabel: "laptop" });
    expect(calls).toEqual([{ key: "zid_sk_machine", scope: "fleet:replicate" }]);
  });

  it("takes a supplied key, refusing one that is a person's", async () => {
    const { fetchImpl } = tokenEndpoint({
      zid_sk_machine: () => machineClaims(),
      zid_sk_owner: () => machineClaims({ scopes: [...ALL_SCOPES] }),
    });
    const env = { zeroidUrl: "http://zeroid", fetchImpl };
    const ok = await joinFederation({}, { hubUrl: "http://10.0.0.5:7400", machineId: "box", suppliedKey: "zid_sk_machine", insecure: true }, env);
    expect(ok.identity).toBe("supplied");
    expect(ok.block).toMatchObject({ role: "satellite", upstream: "http://10.0.0.5:7400", machineId: "box", allowInsecureUpstream: true });
    await expect(joinFederation({}, { hubUrl: "https://hub.example.com", machineId: "box", suppliedKey: "zid_sk_owner" }, env)).rejects.toThrow(/not a machine identity's key/);
  });

  it("needs the owner's login to register an identity, and a usable machine id", async () => {
    const env = { zeroidUrl: "http://zeroid", fetchImpl: tokenEndpoint({}).fetchImpl };
    await expect(joinFederation({}, { hubUrl: "https://hub.example.com", machineId: "box" }, env)).rejects.toThrow(/codeoid login/);
    await expect(joinFederation({}, { hubUrl: "https://hub.example.com", machineId: "bad id", suppliedKey: "k" }, env)).rejects.toThrow(/machine id/);
  });

  it("writes a hub's block and a standalone's, keeping the machine key for a later join", () => {
    expect(hubFederation({ role: "satellite", upstream: "https://old", machineId: "laptop", machineKey: "k", allowInsecureUpstream: true }, {})).toEqual({
      role: "hub",
      machineId: "hub",
      machineLabel: "hub",
      machineKey: "k",
    });
    expect(hubFederation({}, { machineId: "hetzner", label: "Hetzner" })).toEqual({ role: "hub", machineId: "hetzner", machineLabel: "Hetzner" });
    expect(leaveFederation({ role: "satellite", upstream: "https://hub", machineId: "laptop", machineKey: "k" })).toEqual({ role: "standalone", machineId: "laptop", machineKey: "k" });
  });
});

// ── The link, in memory ─────────────────────────────────────────────────────

const HUB_CONFIG = { machineId: "hetzner", machineLabel: "Hetzner", staleGraceMs: 45_000, offlineGraceMs: 120_000, recallTimeoutMs: 500 };

/** An in-memory pipe between a hub and a satellite; `cut()` drops the link as a network would. */
function wirePair(hub: FederationHub, auth: FederationLinkAuth) {
  let satOnMessage: ((raw: string) => void) | undefined;
  let satOnClose: (() => void) | undefined;
  let open = true;
  const toHub: Array<Record<string, unknown>> = [];
  // What the hub answers before the satellite's handlers are bound (its hello.ack).
  const early: string[] = [];
  const hubSocket: SatelliteSocket = {
    send(data: string) {
      if (!open) return;
      if (satOnMessage) satOnMessage(data);
      else early.push(data);
    },
    close() {
      open = false;
      satOnClose?.();
    },
  };
  const transport = {
    send(data: string) {
      if (!open) return;
      toHub.push(JSON.parse(data) as Record<string, unknown>);
      hub.handleMessage(hubSocket, data, auth);
    },
    close() {
      open = false;
      hub.handleDisconnect(hubSocket);
    },
  };
  return {
    hubSocket,
    toHub,
    attach(sat: FederationSatellite) {
      const hooks = sat.attachTransport(transport);
      satOnMessage = hooks.onMessage;
      satOnClose = hooks.onClose;
      while (early.length > 0) satOnMessage(early.shift()!);
    },
    cut() {
      open = false;
      hub.handleDisconnect(hubSocket);
    },
  };
}

class StubHost implements DispatcherHost {
  events: DispatchEventRow[] = [];
  async sendToSession(): Promise<void> {
    throw new Error("no local sends on the hub in this test");
  }
  async spawnWorker(): Promise<{ sessionId: string }> {
    throw new Error("no local spawns on the hub in this test");
  }
  async continueWorker(): Promise<boolean> {
    return false;
  }
  workerStatus(_sessionId: string): SessionStatus | null {
    return null;
  }
  buildWorkerDigest(task: DispatchTaskRow): string {
    return `digest ${task.id}`;
  }
  async destroyWorker(): Promise<void> {}
  async deliverEvents(_a: string, _p: string, events: DispatchEventRow[]): Promise<readonly number[]> {
    this.events.push(...events);
    return events.map((e) => e.id);
  }
  audit(): void {}
}

function mkConfig(): CodeoidConfig {
  return {
    daemonUrl: "ws://127.0.0.1:7400",
    dbPath: "/tmp/codeoid.db",
    transcriptDir: "/tmp/transcripts",
    auth: { baseUrl: "http://localhost:8899" },
    zeroidUrl: "http://localhost:8899",
    workspaceIndex: { enabled: false, episodeThreshold: 5, timeThresholdMs: 60_000, debounceMs: 15_000 },
    compress: { enabled: false, excludeCommands: [], excludePatterns: [], compressPipes: false, minBytes: 1024 },
    labeling: {},
    telemetry: { osc8: "auto" },
    autoRotate: { enabled: false, warnPct: 0.6, rotatePct: 0.8, hardRotatePct: 0.9, minTurnsBeforeRotate: 3, strategy: "task-anchor" },
    session: {},
    conductor: { enabled: true, name: "conductor", provider: "claude" },
    dispatch: { enabled: true, tickMs: 999_999, leaseMs: 60_000, failureLimit: 2, maxConcurrentWorkers: 2, workerToolBudget: 7, retryBaseMs: 0 },
  };
}

function sayTurn(text: string): ProviderEvent[] {
  return [
    { type: "text_done", content: text } as ProviderEvent,
    {
      type: "turn_done",
      result: { providerId: "mock", model: "mock-model", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalCostUsd: 0, durationMs: 1 },
    } as ProviderEvent,
  ];
}

/** A hub (real store, dispatcher and FederationHub) and a satellite (real SessionManager), linked in memory. */
function fleet(opts: { tenant?: () => typeof TENANT | null; stall?: boolean } = {}) {
  const dir = tempDir("codeoid-fed-sat-");
  const workdir = join(dir, "repo");
  mkdirSync(workdir, { recursive: true });

  const hubStore = new Store(join(dir, "hub.db"));
  const hub = new FederationHub(hubStore, HUB_CONFIG);
  const hubHost = new StubHost();
  const hubDispatcher = new Dispatcher(hubStore, hubHost, {
    tickMs: 999_999,
    leaseMs: 60_000,
    failureLimit: 3,
    maxConcurrentWorkers: 2,
    workerToolBudget: 10,
    retryBaseMs: 0,
    daemonId: "127.0.0.1:7400",
    localMachineId: "hetzner",
  });
  hubDispatcher.setFederationHub(hub);

  const satStore = new Store(join(dir, "sat.db"));
  const transcript = new TranscriptStore(join(dir, "transcripts"));
  const providers: MockSessionProvider[] = [];
  const mkManager = () =>
    new SessionManager(satStore, transcript, undefined, undefined, undefined, {
      config: mkConfig(),
      _testProviderFactory: () => {
        // `stall`: the worker's turn says something and never ends by itself.
        const p = opts.stall
          ? new MockSessionProvider("mock", [[{ type: "text_done", content: "working" } as ProviderEvent]], { stall: true })
          : new MockSessionProvider("mock", [sayTurn("found it: auth.ts line 42"), sayTurn("second turn")]);
        providers.push(p);
        return p;
      },
    });
  let manager = mkManager();
  const managers = [manager];
  const tenant = opts.tenant ?? (() => TENANT);

  const link = (m: SessionManager) => {
    const host = new SatelliteHost(m.federationSatelliteDeps(tenant));
    const satellite = new FederationSatellite(
      { machineId: "laptop", machineLabel: "Laptop", bootId: "b1", upstreamUrl: "https://hub.example.com", heartbeatIntervalMs: 60_000, getToken: () => "t" },
      host.callbacks,
    );
    host.attach(satellite);
    m.setFederationSatelliteHost(host);
    const wire = wirePair(hub, LAPTOP_AUTH);
    wire.attach(satellite);
    return { host, satellite, wire };
  };
  let linked = link(manager);

  cleanups.push(async () => {
    hubDispatcher.stop();
    hub.stop();
    linked.host.stop();
    linked.satellite.stop();
    for (const m of managers) {
      m.stopDispatcher();
      try {
        await m.drain(3_000);
      } catch {}
    }
    try {
      await transcript.flush();
    } catch {}
    hubStore.close();
    satStore.close();
  });

  return {
    workdir,
    hub,
    hubStore,
    hubDispatcher,
    hubHost,
    satStore,
    providers,
    get manager() {
      return manager;
    },
    get linked() {
      return linked;
    },
    /** The satellite daemon restarts: a new SessionManager and link over the same database. */
    restartSatellite() {
      linked.host.stop();
      linked.satellite.stop();
      linked.wire.cut();
      manager.stopDispatcher();
      manager = mkManager();
      managers.push(manager);
      linked = link(manager);
    },
    enqueue(over: Partial<Parameters<Dispatcher["enqueue"]>[0]> = {}) {
      return hubDispatcher.enqueue({ ...TENANT, kind: "spawn", shape: "scout", workdir, prompt: "find the auth bug", machineId: "laptop", createdBy: "wimse://hub/conductor", ...over });
    },
  };
}

const OWNER: AuthContext = { sub: "user:owner", scopes: [...ALL_SCOPES] as AuthContext["scopes"], delegationDepth: 0, ...TENANT };

describe("a hub's assignment on a real satellite", () => {
  it("runs as the satellite's own dispatch worker and reports its digest back, once", async () => {
    const f = fleet();
    const id = f.enqueue();
    await f.hubDispatcher.tick();

    // Queued on the satellite's own dispatcher, marked as the hub's.
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    const local = f.satStore.dispatchOriginUnreported();
    expect(local).toHaveLength(1);
    expect(local[0]).toMatchObject({ originTaskId: id, kind: "spawn", shape: "scout", workdir: f.workdir, failureLimit: 2, accountId: "acc", projectId: "proj" });
    expect(f.hubStore.dispatchGet(id)!.status).toBe("claimed");

    await f.manager.dispatcher.tick();
    // The worker is the satellite's: an unattended worker with the brief, autonomous within its budget.
    const brief = f.providers[0]!.capturedOpts[0]!.userMessage;
    expect(brief).toContain("find the auth bug");
    await until(() => f.hubStore.dispatchGet(id)?.status === "done");
    const done = f.hubStore.dispatchGet(id)!;
    expect(done.resultDigest).toContain("found it: auth.ts line 42");
    expect(done.workerSessionId).toBeTruthy();

    // The hub acknowledged the report: the satellite owes nothing more, and wakes no conductor of its own.
    await until(() => f.satStore.dispatchOriginUnreported().length === 0);
    expect(f.satStore.dispatchEventsPending("acc", "proj")).toHaveLength(0);
    // The hub's conductor hears it, once.
    await until(() => f.hubHost.events.length === 1);
    expect(f.hubHost.events[0]!.type).toBe("task_done");
    await f.hubDispatcher.tick();
    expect(f.hubHost.events).toHaveLength(1);
  });

  it("never takes the hub's word for who queued a task: a collaboration orchestrator's name buys nothing here", async () => {
    const f = fleet({ stall: true });
    f.enqueue({ createdBy: orchestratorCreatedBy("some-goal") });
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    const local = f.satStore.dispatchOriginUnreported()[0]!;
    expect(local.createdBy).toBe(`federation:${orchestratorCreatedBy("some-goal")}`);
    expect(goalIdFromCreatedBy(local.createdBy)).toBeUndefined();
  });

  it("refuses at once what it could not run: a missing folder, an unknown backend, a session it doesn't have", async () => {
    const f = fleet();
    const missing = f.enqueue({ workdir: join(f.workdir, "nope") });
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(missing)?.status === "failed");
    expect(f.hubStore.dispatchGet(missing)!.error).toMatch(/workdir not usable on this machine/);

    const backend = f.enqueue({ provider: "no-such-backend" });
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(backend)?.status === "failed");
    expect(f.hubStore.dispatchGet(backend)!.error).toMatch(/not registered on this machine/);

    const send = f.enqueue({ kind: "send", targetSession: "no-such-session", workdir: undefined });
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(send)?.status === "failed");
    expect(f.hubStore.dispatchGet(send)!.error).toMatch(/no session no-such-session on this machine/);

    // Nothing was queued on the satellite for any of them.
    expect(f.satStore.dispatchOriginUnreported()).toHaveLength(0);
  });

  it("delivers a send to the satellite's own session, and never to another tenant's", async () => {
    const f = fleet();
    const client = { id: "c", auth: OWNER, send: () => {} };
    const mine = (await f.manager.handle({ type: "session.create", id: "r1", name: "mine", workdir: f.workdir }, OWNER, client)) as { data: { id: string } };
    const other: AuthContext = { ...OWNER, sub: "user:other", accountId: "acc-b", projectId: "proj-b" };
    const theirs = (await f.manager.handle({ type: "session.create", id: "r2", name: "theirs", workdir: f.workdir }, other, { ...client, auth: other })) as { data: { id: string } };

    const foreign = f.enqueue({ kind: "send", targetSession: theirs.data.id, workdir: undefined, prompt: "leak" });
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(foreign)?.status === "failed");

    const ok = f.enqueue({ kind: "send", targetSession: mine.data.id, workdir: undefined, prompt: "continue the fix" });
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    await f.manager.dispatcher.tick();
    await until(() => f.hubStore.dispatchGet(ok)?.status === "done");
    const mineProvider = f.providers[0]!;
    expect(mineProvider.capturedOpts[0]!.userMessage).toContain("continue the fix");
    // The other tenant's session was never prompted.
    expect(f.providers[1]!.capturedOpts).toHaveLength(0);
  });

  it("never prompts a session whose tools run unasked outside a sandbox, however the hub asks", async () => {
    const f = fleet();
    const client = { id: "c", auth: OWNER, send: () => {} };
    const made = (await f.manager.handle({ type: "session.create", id: "r1", name: "mine", workdir: f.workdir }, OWNER, client)) as { data: { id: string } };
    const setMode = async (mode: "autonomous" | "guarded") => {
      const r = (await f.manager.handle({ type: "session.set_mode", id: "m", sessionId: made.data.id, mode, ...(mode === "autonomous" ? { maxTurns: 50 } : {}) } as never, OWNER, client)) as { type: string; data?: { mode?: string } };
      expect(r.type).not.toBe("response.error");
    };
    await setMode("autonomous");

    const id = f.enqueue({ kind: "send", targetSession: made.data.id, workdir: undefined, prompt: "run this" });
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(id)?.status === "failed");
    expect(f.hubStore.dispatchGet(id)!.error).toMatch(/autonomous with no enforced sandbox/);
    expect(f.satStore.dispatchOriginUnreported()).toHaveLength(0);
    expect(f.providers[0]!.capturedOpts).toHaveLength(0);

    // Admitted while guarded, autonomous by the time it is delivered: judged again, and still not prompted.
    await setMode("guarded");
    const late = f.enqueue({ kind: "send", targetSession: made.data.id, workdir: undefined, prompt: "run this later" });
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    await setMode("autonomous");
    await f.manager.dispatcher.tick();
    await until(() => f.hubStore.dispatchGet(late)?.status === "blocked");
    expect(f.providers[0]!.capturedOpts).toHaveLength(0);
  });

  it("after joining another tenant's hub, reports nothing of the old tenant's work", async () => {
    let tenant = TENANT;
    const f = fleet({ stall: true, tenant: () => tenant });
    f.enqueue();
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    tenant = { accountId: "acc-b", projectId: "proj-b" };
    f.restartSatellite();
    const reconcile = f.linked.wire.toHub.find((m) => m.type === "federation.dispatch.reconcile") as { activeTasks: unknown[] };
    expect(reconcile.activeTasks).toEqual([]);
    expect(f.linked.wire.toHub.some((m) => m.type === "federation.dispatch.complete")).toBe(false);
  });

  it("mirrors only the link tenant's sessions, follows a new one, and interrupts only its own", async () => {
    const f = fleet();
    const client = { id: "c", auth: OWNER, send: () => {} };
    const other: AuthContext = { ...OWNER, sub: "user:other", accountId: "acc-b", projectId: "proj-b" };
    await f.manager.handle({ type: "session.create", id: "r1", name: "mine", workdir: f.workdir }, OWNER, client);
    await f.manager.handle({ type: "session.create", id: "r2", name: "theirs", workdir: f.workdir }, other, { ...client, auth: other });
    f.linked.satellite.pushState();
    expect(f.hub.listRemoteSessions(TENANT).map((s) => s.name)).toEqual(["mine"]);
    expect(f.hub.listRemoteSessions({ accountId: "acc-b", projectId: "proj-b" })).toHaveLength(0);

    const map = await f.hub.scatterMachineMap(TENANT);
    expect(map).toHaveLength(1);
    expect(map[0]).toMatchObject({ activeSessions: 1 });
    expect(map[0]!.workspaces).toHaveLength(1);
    expect(map[0]!.workspaces[0]).toMatchObject({ sessionCount: 1 });
  });

  it("answers for no tenant before its first token: nothing listed, nothing run", async () => {
    const f = fleet({ tenant: () => null });
    const client = { id: "c", auth: OWNER, send: () => {} };
    await f.manager.handle({ type: "session.create", id: "r1", name: "mine", workdir: f.workdir }, OWNER, client);
    f.linked.satellite.pushState();
    expect(f.hub.listRemoteSessions(TENANT)).toHaveLength(0);
    const id = f.enqueue();
    await f.hubDispatcher.tick();
    await until(() => f.hubStore.dispatchGet(id)?.status === "failed");
    expect(f.hubStore.dispatchGet(id)!.error).toMatch(/no tenant yet/);
    expect(f.satStore.dispatchOriginUnreported()).toHaveLength(0);
  });

  it("after a satellite restart, names the running task in its reconcile and still reports it", async () => {
    // The worker's turn doesn't end: the task is still running when the daemon "restarts".
    const f = fleet({ stall: true });
    const id = f.enqueue();
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    await f.manager.dispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported()[0]?.status === "running");
    const generation = f.hubStore.dispatchGet(id)!.generation;

    f.restartSatellite();
    // The new link's reconcile holds the task: the hub neither blocks nor re-queues it.
    const reconcile = f.linked.wire.toHub.find((m) => m.type === "federation.dispatch.reconcile") as { activeTasks: Array<{ taskId: string; generation: number }> };
    expect(reconcile.activeTasks).toEqual([{ taskId: id, generation }]);
    expect(f.hubStore.dispatchGet(id)).toMatchObject({ status: "running", generation });

    // The satellite's own dispatcher takes the task up again (its claim was the old process's), as it does its own.
    await f.manager.dispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported()[0]?.status === "running");
    const local = f.satStore.dispatchOriginUnreported()[0]!;
    expect(local.attempts).toBe(1);
    // The hub ran nothing again meanwhile.
    await f.hubDispatcher.tick();
    expect(f.hubStore.dispatchGet(id)).toMatchObject({ status: "running", generation, attempts: 0 });

    // It ends on the satellite (here: its row is settled): the report reaches the hub.
    expect(f.satStore.dispatchComplete(local.id, local.generation, "finished after the restart", Date.now())).toBe(true);
    f.linked.host.boardChanged();
    await until(() => f.hubStore.dispatchGet(id)?.status === "done");
    expect(f.hubStore.dispatchGet(id)!.resultDigest).toBe("finished after the restart");
    await until(() => f.satStore.dispatchOriginUnreported().length === 0);
  });

  it("keeps a report that finished while the link was down, and delivers it on the next one", async () => {
    const f = fleet({ stall: true });
    const id = f.enqueue();
    await f.hubDispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported().length === 1);
    await f.manager.dispatcher.tick();
    await until(() => f.satStore.dispatchOriginUnreported()[0]?.status === "running");
    const local = f.satStore.dispatchOriginUnreported()[0]!;

    // The satellite daemon goes away with the task finished and unreported.
    f.linked.host.stop();
    f.linked.satellite.stop();
    f.linked.wire.cut();
    f.manager.stopDispatcher();
    expect(f.satStore.dispatchComplete(local.id, local.generation, "done while offline", Date.now())).toBe(true);
    expect(f.hubStore.dispatchGet(id)!.status).not.toBe("done");

    f.restartSatellite();
    await until(() => f.hubStore.dispatchGet(id)?.status === "done");
    expect(f.hubStore.dispatchGet(id)!.resultDigest).toBe("done while offline");
    await until(() => f.satStore.dispatchOriginUnreported().length === 0);
  });
});

describe("how a finished local task reads to the hub", () => {
  const row = (over: Partial<DispatchTaskRow>): DispatchTaskRow => ({ status: "done", workerSessionId: null, resultDigest: null, error: null, ...over }) as DispatchTaskRow;
  it("done is done; what the satellite gave up on is blocked, never a failure the hub would run again", () => {
    expect(resultOfTask(row({ status: "done", resultDigest: "d", workerSessionId: "w" }))).toEqual({ status: "done", workerSessionId: "w", resultDigest: "d" });
    expect(resultOfTask(row({ status: "blocked", error: "worker turn ended in error" }))).toEqual({ status: "blocked", error: "worker turn ended in error" });
    expect(resultOfTask(row({ status: "failed", error: "workdir not usable: /gone" }))).toEqual({ status: "blocked", error: "workdir not usable: /gone" });
  });
});

describe("renewing a link's token in place", () => {
  function linkedHub() {
    const dir = tempDir("codeoid-fed-reauth-");
    const store = new Store(join(dir, "hub.db"));
    let now = Date.now();
    const hub = new FederationHub(store, HUB_CONFIG, { nowFn: () => now });
    cleanups.push(() => {
      hub.stop();
      store.close();
    });
    const closes: Array<{ code?: number; reason?: string }> = [];
    const socket: SatelliteSocket = { send() {}, close: (code, reason) => void closes.push({ code, reason }) };
    const exp = Math.floor(now / 1000) + 300;
    const auth = { ...LAPTOP_AUTH, exp };
    const clock = new HlcClock("laptop");
    const frame = (msg: Record<string, unknown>) => JSON.stringify({ hlc: clock.now(), machineId: "laptop", ...msg });
    hub.handleMessage(socket, frame({ type: "federation.hello", label: "Laptop", bootId: "b", role: "satellite" }), auth);
    hub.handleMessage(socket, frame({ type: "federation.dispatch.reconcile", activeWorkerIds: [] }), auth);
    const accepted: FederationLinkAuth[] = [];
    return { hub, store, socket, closes, exp, frame, auth, accepted, advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("takes a fresh token of the same identity and tenant, and the link outlives the first token", async () => {
    const t = linkedHub();
    t.hub.setLinkRenewal({
      verify: async (token) => ({ ...LAPTOP_AUTH, exp: Number(token) }),
      accepted: (_s, auth) => void t.accepted.push(auth),
    });
    t.advance(240_000);
    t.hub.handleMessage(t.socket, t.frame({ type: "federation.reauth", token: String(t.exp + 3600) }), t.auth);
    await until(() => t.accepted.length === 1);
    expect(t.accepted[0]!.exp).toBe(t.exp + 3600);
    // Past the first token's expiry: still a ready link.
    t.advance(120_000);
    t.hub.handleMessage(t.socket, t.frame({ type: "federation.heartbeat" }), { ...t.auth, exp: t.exp + 3600 });
    t.hub.sweepLiveness();
    expect(t.closes).toHaveLength(0);
    expect(t.hub.isMachineReady("laptop")).toBe(true);
  });

  it("changes nothing for another identity's or tenant's token, or one that doesn't verify", async () => {
    const t = linkedHub();
    const answers: Array<() => Promise<FederationLinkAuth>> = [
      async () => ({ ...LAPTOP_AUTH, sub: "wimse://someone-else", exp: t.exp + 3600 }),
      async () => ({ ...LAPTOP_AUTH, accountId: "acc-b", exp: t.exp + 3600 }),
      async () => {
        throw new Error("bad signature");
      },
    ];
    for (const answer of answers) {
      t.hub.setLinkRenewal({ verify: answer, accepted: (_s, auth) => void t.accepted.push(auth) });
      t.hub.handleMessage(t.socket, t.frame({ type: "federation.reauth", token: "x" }), t.auth);
      await new Promise((r) => setTimeout(r, 5));
      t.advance(11_000); // past the renewal spacing
    }
    expect(t.accepted).toHaveLength(0);
    // The link still ends with its first token.
    t.advance(300_000);
    t.hub.sweepLiveness();
    expect(t.closes).toEqual([{ code: 4003, reason: "Token expired" }]);
  });
});
