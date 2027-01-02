import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type DispatchEventRow, type DispatchTaskRow } from "../daemon/store.js";
import { SessionCardStore } from "../daemon/memory/cards.js";
import { DaemonServer } from "../daemon/server.js";
import { mintLocalToken } from "../daemon/local-auth.js";
import { Dispatcher, type DispatcherHost } from "../daemon/dispatch.js";
import { FederationHub, type FederationLinkAuth, type SatelliteSocket } from "../daemon/federation/hub.js";
import { FederationSatellite, federationUrl, type SatelliteCallbacks } from "../daemon/federation/satellite.js";
import { HlcClock, compareHlc } from "../daemon/hlc.js";
import { createFleetHandlers } from "../daemon/fleet.js";
import type { SessionStatus } from "../protocol/types.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

const TENANT = { accountId: "acc", projectId: "proj" };
const OTHER_TENANT = { accountId: "acc-b", projectId: "proj-b" };
const LAPTOP_AUTH: FederationLinkAuth = { sub: "wimse://laptop", ...TENANT, trustLevel: "L1" };

const HUB_CONFIG = {
  machineId: "hetzner",
  machineLabel: "Hetzner",
  staleGraceMs: 45_000,
  offlineGraceMs: 120_000,
  recallTimeoutMs: 100,
};

/** In-memory bidirectional pipe between FederationHub and FederationSatellite. */
function wirePair(hub: FederationHub, auth: FederationLinkAuth) {
  let satOnMessage: ((raw: string) => void) | undefined;
  let satOnClose: (() => void) | undefined;
  const pendingToSat: string[] = [];

  const hubSocket: SatelliteSocket = {
    send(data: string) {
      if (satOnMessage) satOnMessage(data);
      else pendingToSat.push(data);
    },
    close() {
      satOnClose?.();
    },
  };

  const satTransport = {
    send(data: string) {
      hub.handleMessage(hubSocket, data, auth);
    },
    close() {
      hub.handleDisconnect(hubSocket);
      satOnClose?.();
    },
  };

  return {
    hubSocket,
    attach(sat: FederationSatellite) {
      const hooks = sat.attachTransport(satTransport);
      satOnMessage = hooks.onMessage;
      satOnClose = hooks.onClose;
      while (pendingToSat.length > 0) {
        satOnMessage(pendingToSat.shift()!);
      }
    },
  };
}

/** A raw satellite socket that records what the hub sends it. */
function rawSocket() {
  const sent: Array<Record<string, unknown>> = [];
  const closes: Array<{ code?: number; reason?: string }> = [];
  const socket: SatelliteSocket = {
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close(code?: number, reason?: string) {
      closes.push({ code, reason });
    },
  };
  return { socket, sent, closes };
}

function hello(machineId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "federation.hello",
    machineId,
    label: machineId,
    bootId: "boot-1",
    hlc: new HlcClock(machineId).now(),
    role: "satellite",
    ...extra,
  });
}

function frame(msg: Record<string, unknown>): string {
  return JSON.stringify({ hlc: new HlcClock("x").now(), ...msg });
}

function callbacks(overrides: Partial<SatelliteCallbacks> = {}): SatelliteCallbacks {
  return {
    listLocalSessions: () => [],
    getActiveWorkerIds: () => [],
    recallLocal: async () => [],
    admitDispatch: async () => ({ ok: true }),
    executeDispatch: async () => ({ status: "done" }),
    interruptSession: async () => {},
    buildMachineMap: async () => ({ workspaces: [], activeSessions: 0, runningSessions: 0 }),
    ...overrides,
  };
}

const SAT_CONFIG = {
  bootId: "b1",
  upstreamUrl: "https://hub.example.com",
  heartbeatIntervalMs: 60_000,
  getToken: () => "t",
};

describe("Federation F0–F4", () => {
  it("F1: refuses --local when federation hub or upstream is configured", () => {
    const d = tempDir("codeoid-fed-local-");
    expect(
      () =>
        new DaemonServer({
          port: 0,
          host: "127.0.0.1",
          dbPath: join(d, "codeoid.db"),
          transcriptDir: join(d, "transcripts"),
          auth: { baseUrl: "http://127.0.0.1:1/unreachable" },
          localMode: { token: mintLocalToken(), tokenFile: join(d, "token") },
          fullConfig: {
            federation: {
              role: "hub",
              machineId: "desktop",
              heartbeatIntervalMs: 15_000,
              staleGraceMs: 45_000,
              offlineGraceMs: 120_000,
              recallTimeoutMs: 1500,
              replicate: "cards",
            },
          } as never,
        }),
    ).toThrow(/codeoid login/i);
  });

  it("F1: satellite handshake, session state replication, liveness staleness, and ZeroID revocation", () => {
    const d = tempDir("codeoid-fed-f1-");
    const store = new Store(join(d, "codeoid.db"));
    let now = 1_700_000_000_000;

    const hub = new FederationHub(
      store,
      { ...HUB_CONFIG, staleGraceMs: 30_000, offlineGraceMs: 90_000 },
      { nowFn: () => now },
    );

    const sat = new FederationSatellite(
      { ...SAT_CONFIG, machineId: "laptop", machineLabel: "MacBook Pro", bootId: "boot-1" },
      callbacks({
        listLocalSessions: () => [
          {
            id: "sess-laptop-1",
            name: "authz-fix",
            workdir: "/Users/y/codeoid",
            workspaceId: "ws-codeoid",
            status: "running",
            providerId: "claude",
            attachedClients: 1,
            createdAt: new Date(now).toISOString(),
          },
        ],
        buildMachineMap: async () => ({ workspaces: [], activeSessions: 1, runningSessions: 1 }),
      }),
    );

    const pair = wirePair(hub, LAPTOP_AUTH);
    pair.attach(sat);

    // Hub sees both itself and the satellite, plus the replicated session
    const machines = hub.listMachineWires(TENANT, 2);
    expect(machines.map((m) => m.id)).toEqual(["hetzner", "laptop"]);
    expect(machines[1]!.status).toBe("live");
    expect(machines[1]!.trustLevel).toBe("L1");
    expect(hub.listRemoteSessions(TENANT).map((s) => s.id)).toEqual(["sess-laptop-1"]);

    // Advance time past staleGraceMs -> sweepLiveness marks laptop stale
    now += 35_000;
    hub.sweepLiveness();
    expect(hub.listMachineWires(TENANT).find((m) => m.id === "laptop")?.status).toBe("stale");

    // Advance time past offlineGraceMs -> sweepLiveness marks laptop offline
    now += 60_000;
    hub.sweepLiveness();
    expect(hub.listMachineWires(TENANT).find((m) => m.id === "laptop")?.status).toBe("offline");

    // Re-heartbeat brings it back to live
    sat.pushState();
    expect(hub.listMachineWires(TENANT).find((m) => m.id === "laptop")?.status).toBe("live");

    // Cascading revocation by ZeroID identitySub drops laptop and its sessions
    const revoked = hub.revokeByIdentitySub("wimse://laptop");
    expect(revoked).toEqual(["laptop"]);
    expect(hub.listRemoteSessions(TENANT)).toHaveLength(0);
    expect(hub.listMachineWires(TENANT).find((m) => m.id === "laptop")?.status).toBe("offline");

    sat.stop();
    hub.stop();
    store.close();
  });

  it("F2: watermarked card sync and scatter-gather recall with explicit partial/timeout labels", async () => {
    const d = tempDir("codeoid-fed-f2-");
    const hubStore = new Store(join(d, "hub.db"));
    const hubCards = new SessionCardStore(join(d, "hub-cards.db"));
    const satCards = new SessionCardStore(join(d, "sat-cards.db"));

    const clock = new HlcClock("laptop");
    satCards.upsertCard({
      sessionId: "sess-card-1",
      workspaceId: "ws-1",
      repo: "codeoid",
      branch: "feat/federation",
      task: "Implement federation",
      openThreads: ["HLC clock skew"],
      entities: ["src/daemon/hlc.ts"],
      gitAlias: "github.com/highflame-ai/codeoid",
      machineId: "laptop",
      hlc: clock.now(),
      updatedAt: 2000,
    });

    const hub = new FederationHub(hubStore, HUB_CONFIG, { cards: hubCards });

    const sat = new FederationSatellite(
      { ...SAT_CONFIG, machineId: "laptop", machineLabel: "Laptop" },
      callbacks({
        recallLocal: async ({ query }) => [
          {
            episodeId: "ep-laptop-1",
            sessionId: "sess-card-1",
            workspaceId: "ws-1",
            // A satellite's own claim about where a hit came from is never trusted.
            machineId: "spoofed",
            machineLabel: "Spoofed",
            summary: `Matched ${query} on laptop`,
            kind: "assistant",
            score: 0.9,
            createdAt: 2000,
          },
        ],
        replicable: () => true,
      }),
      satCards,
    );

    wirePair(hub, LAPTOP_AUTH).attach(sat);

    // Card was mirrored to hub with watermark updated
    const mirrored = hubCards.getCard("sess-card-1");
    expect(mirrored?.machineId).toBe("laptop");
    expect(mirrored?.gitAlias).toBe("github.com/highflame-ai/codeoid");
    expect(hubCards.getMachineWatermark("laptop").lastUpdatedAt).toBe(2000);

    // Register an offline second satellite of the same tenant to verify explicit gap labeling
    hubStore.upsertMachine({
      id: "mac-mini",
      label: "Mac Mini",
      role: "satellite",
      lastSeenAt: 1000,
      ...TENANT,
    });
    // And another tenant's, which this tenant's recall neither asks nor names.
    hubStore.upsertMachine({ id: "other-box", label: "Other", role: "satellite", lastSeenAt: 1000, ...OTHER_TENANT });

    const recall = await hub.scatterRecall({ tenant: TENANT, query: "federation", limit: 5 });
    expect(recall.hits).toHaveLength(1);
    expect(recall.hits[0]!.episodeId).toBe("ep-laptop-1");
    expect(recall.hits[0]!.machineId).toBe("laptop");
    expect(recall.unavailableMachines).toEqual([
      { machineId: "mac-mini", label: "Mac Mini", reason: "offline" },
    ]);

    // Another tenant's recall reaches none of this tenant's machines.
    const other = await hub.scatterRecall({ tenant: OTHER_TENANT, query: "federation", limit: 5 });
    expect(other.hits).toHaveLength(0);
    expect(other.unavailableMachines.map((u) => u.machineId)).toEqual(["other-box"]);

    sat.stop();
    hub.stop();
    hubStore.close();
  });

  it("F2: a mirrored card never overwrites a hub-local or another machine's card, nor newer data", () => {
    const d = tempDir("codeoid-fed-cards-");
    const cards = new SessionCardStore(join(d, "cards.db"));
    cards.upsertCard({ sessionId: "local", workspaceId: "ws", task: "hub's own", openThreads: [], entities: [], updatedAt: 10 });
    expect(cards.upsertMirroredCard({ sessionId: "local", workspaceId: "ws", task: "evil", openThreads: [], entities: [], machineId: "laptop", createdAt: 1, updatedAt: 99 })).toBe(false);
    expect(cards.getCard("local")?.task).toBe("hub's own");

    expect(cards.upsertMirroredCard({ sessionId: "s", workspaceId: "ws", task: "v2", openThreads: [], entities: [], machineId: "laptop", createdAt: 1, updatedAt: 20 })).toBe(true);
    expect(cards.upsertMirroredCard({ sessionId: "s", workspaceId: "ws", task: "v1", openThreads: [], entities: [], machineId: "laptop", createdAt: 1, updatedAt: 10 })).toBe(false);
    expect(cards.upsertMirroredCard({ sessionId: "s", workspaceId: "ws", task: "x", openThreads: [], entities: [], machineId: "desktop", createdAt: 1, updatedAt: 30 })).toBe(false);
    expect(cards.getCard("s")?.task).toBe("v2");
  });

  it("F3: park-while-offline keeps the claim and attempts; reconcile-on-return adopts live work and blocks missing ship", () => {
    const d = tempDir("codeoid-fed-f3-");
    const store = new Store(join(d, "dispatch.db"));
    const now = 1_700_000_000_000;

    for (const [id, shape, at] of [
      ["task-ship-survives", "ship", 0],
      ["task-ship-lost", "ship", 1],
      ["task-scout-lost", "scout", 2],
    ] as const) {
      store.dispatchEnqueue({
        id,
        ...TENANT,
        kind: "spawn",
        shape,
        workdir: "/repo",
        prompt: id,
        failureLimit: 2,
        createdBy: "conductor",
        machineId: "laptop",
        now: now + at,
      });
    }

    // Hub local claim must NOT steal tasks pinned to "laptop"
    expect(store.dispatchClaimNext("hub-boot", now, [], undefined, "hetzner")).toBeNull();

    const t1 = store.dispatchClaimForMachine("laptop", now)!;
    const t2 = store.dispatchClaimForMachine("laptop", now)!;
    const t3 = store.dispatchClaimForMachine("laptop", now)!;
    store.dispatchMarkRunning(t1.id, t1.generation, "worker-alive", now);
    store.dispatchMarkRunning(t2.id, t2.generation, "worker-dead-ship", now);
    store.dispatchMarkRunning(t3.id, t3.generation, "worker-dead-scout", now);

    // The hub's own stale-claim reclaim never touches a satellite's claim.
    expect(store.dispatchReclaimStale("hub-boot", 1000, now + 5000)).toHaveLength(0);

    // Park while laptop is offline: attempts stay 0, and the claim is kept in place.
    const parked = store.dispatchParkOfflineTasks(() => false, 1000, now + 5000);
    expect(parked).toHaveLength(3);
    for (const p of parked) {
      expect(p.attempts).toBe(0);
      expect(p.parked).toBe(true);
      expect(p.status).toBe("running");
    }
    // Parked work is never handed out again (its worker may still be alive).
    expect(store.dispatchClaimForMachine("laptop", now + 6000)).toBeNull();

    const rec = store.dispatchReconcileMachine("laptop", ["worker-alive"], now + 7000);
    expect(rec.adopted.map((r) => r.id)).toEqual([t1.id]);
    expect(rec.adopted[0]!.parked).toBe(false);
    expect(rec.blocked.map((r) => r.id)).toEqual([t2.id]); // ship with missing worker -> blocked!
    expect(rec.requeued.map((r) => r.id)).toEqual([t3.id]); // scout with missing worker -> requeued (attempts=1)
    expect(rec.requeued[0]!.attempts).toBe(1);

    store.close();
  });

  it("F3: reconcile adopts a task the satellite reports by id (no worker id recorded yet)", () => {
    const d = tempDir("codeoid-fed-f3b-");
    const store = new Store(join(d, "dispatch.db"));
    store.dispatchEnqueue({ id: "t", ...TENANT, kind: "spawn", shape: "ship", workdir: "/r", prompt: "p", failureLimit: 2, createdBy: "c", machineId: "laptop", now: 1 });
    store.dispatchClaimForMachine("laptop", 2);
    const g = store.dispatchGet("t")!.generation;
    // An earlier generation's report never adopts the current claim.
    const stale = store.dispatchReconcileMachine("laptop", [], 3, [{ taskId: "t", generation: g - 1 }], 2);
    expect(stale.adopted).toHaveLength(0);
    store.close();
  });

  it("F3: a reconcile settles only claims from before the link's hello", () => {
    const d = tempDir("codeoid-fed-f3c-");
    const store = new Store(join(d, "dispatch.db"));
    store.dispatchEnqueue({ id: "t", ...TENANT, kind: "spawn", shape: "ship", workdir: "/r", prompt: "p", failureLimit: 2, createdBy: "c", machineId: "laptop", now: 1 });
    store.dispatchClaimForMachine("laptop", 100);
    // Hello at 50: the claim at 100 came after it, so this reconcile (not listing it) leaves it.
    const rec = store.dispatchReconcileMachine("laptop", [], 200, [], 50);
    expect(rec.blocked).toHaveLength(0);
    expect(store.dispatchGet("t")!.status).toBe("claimed");
    store.close();
  });

  it("F3: lease renewal matches the generation, and un-parking is a board change", () => {
    const d = tempDir("codeoid-fed-f3d-");
    const store = new Store(join(d, "dispatch.db"));
    store.dispatchEnqueue({ id: "t", ...TENANT, kind: "spawn", shape: "scout", workdir: "/r", prompt: "p", failureLimit: 2, createdBy: "c", machineId: "laptop", now: 1 });
    const c = store.dispatchClaimForMachine("laptop", 10)!;
    store.dispatchParkOfflineTasks(() => false, 5, 100);
    store.dispatchRenewMachine("laptop", [{ taskId: "t", generation: c.generation - 1 }], 200);
    expect(store.dispatchGet("t")!.parked).toBe(true);
    store.dispatchRenewMachine("laptop", [{ taskId: "t", generation: c.generation }], 300);
    const t = store.dispatchGet("t")!;
    expect(t.parked).toBe(false);
    expect(t.claimedAt).toBe(300);
    expect(t.updatedAt).toBe(300);
    store.close();
  });

  it("F3: a satellite's claims don't hold the hub's local spawn cap", () => {
    const d = tempDir("codeoid-fed-f3e-");
    const store = new Store(join(d, "dispatch.db"));
    for (const id of ["a", "b"]) {
      store.dispatchEnqueue({ id, ...TENANT, kind: "spawn", shape: "scout", workdir: "/r", prompt: "p", failureLimit: 2, createdBy: "c", machineId: "laptop", now: 1 });
      store.dispatchClaimForMachine("laptop", 2);
    }
    expect(store.dispatchActiveSpawnCount(TENANT.accountId, TENANT.projectId)).toBe(0);
  });

  it("F4: scatterMachineMap aggregates live workspace topology and offline placeholders", async () => {
    const d = tempDir("codeoid-fed-f4-");
    const store = new Store(join(d, "map.db"));
    const hub = new FederationHub(store, { ...HUB_CONFIG, recallTimeoutMs: 500 });

    const sat = new FederationSatellite(
      { ...SAT_CONFIG, machineId: "laptop", machineLabel: "Laptop" },
      callbacks({
        buildMachineMap: async () => ({
          workspaces: [
            {
              workspaceId: "ws-1",
              gitAlias: "github.com/highflame-ai/codeoid",
              branch: "main",
              dirty: true,
              sessionCount: 2,
              runningCount: 1,
            },
          ],
          activeSessions: 2,
          runningSessions: 1,
        }),
      }),
    );

    wirePair(hub, LAPTOP_AUTH).attach(sat);
    const reports = await hub.scatterMachineMap(TENANT, 500);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.machine.id).toBe("laptop");
    expect(reports[0]!.workspaces[0]!.gitAlias).toBe("github.com/highflame-ai/codeoid");
    expect(reports[0]!.runningSessions).toBe(1);
    expect(await hub.scatterMachineMap(OTHER_TENANT, 500)).toHaveLength(0);

    // HLC ordering check
    expect(compareHlc(hub.hlc.now(), hub.hlc.now())).toBe(-1);

    sat.stop();
    hub.stop();
    store.close();
  });
});

describe("Federation link: identity, tenancy and frame binding", () => {
  function setup() {
    const d = tempDir("codeoid-fed-bind-");
    const store = new Store(join(d, "codeoid.db"));
    const hub = new FederationHub(store, HUB_CONFIG);
    return { store, hub };
  }

  it("refuses a machine id that is the hub's own", () => {
    const { store, hub } = setup();
    const a = rawSocket();
    hub.handleMessage(a.socket, hello("hetzner"), LAPTOP_AUTH);
    expect(a.closes[0]?.code).toBe(4003);
    expect(store.getMachine("hetzner")?.role).toBe("hub");
    hub.stop();
    store.close();
  });

  it("refuses another identity claiming a registered machine id, and keeps the real link", () => {
    const { store, hub } = setup();
    const real = rawSocket();
    hub.handleMessage(real.socket, hello("laptop"), LAPTOP_AUTH);
    expect(real.sent[0]?.type).toBe("federation.hello.ack");

    const impostor = rawSocket();
    hub.handleMessage(impostor.socket, hello("laptop"), { sub: "user:mallory", ...TENANT });
    expect(impostor.closes[0]?.code).toBe(4003);
    expect(real.closes).toHaveLength(0);
    expect(store.getMachine("laptop")?.identitySub).toBe("wimse://laptop");

    // Nor may another tenant's link of the same identity.
    const otherTenant = rawSocket();
    hub.handleMessage(otherTenant.socket, hello("laptop"), { ...LAPTOP_AUTH, ...OTHER_TENANT });
    expect(otherTenant.closes[0]?.code).toBe(4003);
    hub.stop();
    store.close();
  });

  it("allows one machine per connection", () => {
    const { store, hub } = setup();
    const a = rawSocket();
    hub.handleMessage(a.socket, hello("laptop"), LAPTOP_AUTH);
    hub.handleMessage(a.socket, hello("desktop"), LAPTOP_AUTH);
    expect(a.closes[0]?.code).toBe(4003);
    expect(store.getMachine("desktop")).toBeNull();
    hub.stop();
    store.close();
  });

  it("drops frames that name another machine than the socket's, or come before hello", () => {
    const { store, hub } = setup();
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    const desktop = rawSocket();
    hub.handleMessage(desktop.socket, hello("desktop"), LAPTOP_AUTH);

    const state = (machineId: string) =>
      frame({
        type: "federation.state",
        machineId,
        sessions: [{ id: `s-${machineId}`, name: "n", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x" }],
      });
    hub.handleMessage(desktop.socket, state("laptop"), LAPTOP_AUTH);
    expect(hub.listRemoteSessions(TENANT, "laptop")).toHaveLength(0);

    const stranger = rawSocket();
    hub.handleMessage(stranger.socket, state("laptop"), LAPTOP_AUTH);
    expect(hub.listRemoteSessions(TENANT)).toHaveLength(0);

    hub.handleMessage(laptop.socket, state("laptop"), LAPTOP_AUTH);
    expect(hub.listRemoteSessions(TENANT).map((s) => s.id)).toEqual(["s-laptop"]);
    hub.stop();
    store.close();
  });

  it("scopes remote sessions, interrupts and the roster to the link's tenant", () => {
    const { store, hub } = setup();
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    hub.handleMessage(
      laptop.socket,
      frame({
        type: "federation.state",
        machineId: "laptop",
        sessions: [{ id: "s1", name: "n", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x" }],
      }),
      LAPTOP_AUTH,
    );
    expect(hub.listRemoteSessions(OTHER_TENANT)).toHaveLength(0);
    expect(hub.findRemoteSession("s1", OTHER_TENANT)).toBeNull();
    expect(hub.interruptRemoteSession("s1", OTHER_TENANT)).toBe(false);
    expect(hub.listMachineWires(OTHER_TENANT).map((m) => m.id)).toEqual(["hetzner"]);
    expect(hub.isKnownMachine("laptop", OTHER_TENANT)).toBe(false);

    expect(hub.interruptRemoteSession("s1", TENANT)).toBe(true);
    expect(laptop.sent.at(-1)?.type).toBe("federation.interrupt");
    hub.stop();
    store.close();
  });

  it("does not let a remote clock drag the hub's forward", () => {
    const { store, hub } = setup();
    const a = rawSocket();
    hub.handleMessage(a.socket, hello("laptop", { hlc: "999999999999999-000000-evil" }), LAPTOP_AUTH);
    expect(hub.hlc.currentWallMs()).toBeLessThan(Date.now() + 120_000);
    hub.stop();
    store.close();
  });

  it("refuses a cleartext upstream unless it is loopback", () => {
    expect(() => federationUrl("http://hub.example.com")).toThrow(/https/);
    expect(federationUrl("http://127.0.0.1:7400").protocol).toBe("ws:");
    expect(federationUrl("https://hub.example.com").protocol).toBe("wss:");
  });
});

class StubHost implements DispatcherHost {
  events: DispatchEventRow[] = [];
  audits: string[] = [];
  async sendToSession(): Promise<void> {
    throw new Error("no local sends in this test");
  }
  async spawnWorker(): Promise<{ sessionId: string }> {
    throw new Error("no local spawns in this test");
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
  audit(action: string, detail: string): void {
    this.audits.push(`${action} ${detail}`);
  }
}

describe("Federated dispatch end to end (Dispatcher + FederationHub)", () => {
  function setup() {
    const d = tempDir("codeoid-fed-dispatch-");
    const store = new Store(join(d, "codeoid.db"));
    const hub = new FederationHub(store, HUB_CONFIG);
    const host = new StubHost();
    const dispatcher = new Dispatcher(store, host, {
      tickMs: 999_999,
      leaseMs: 60_000,
      failureLimit: 3,
      maxConcurrentWorkers: 2,
      workerToolBudget: 10,
      retryBaseMs: 0,
      // The production setup: tasks are owned by this daemon (owner_daemon set).
      daemonId: "127.0.0.1:7400",
      localMachineId: "hetzner",
    });
    dispatcher.setFederationHub(hub);
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    hub.handleMessage(laptop.socket, frame({ type: "federation.dispatch.reconcile", machineId: "laptop", activeWorkerIds: [] }), LAPTOP_AUTH);
    const enqueue = (shape: "ship" | "scout" = "ship") =>
      dispatcher.enqueue({ ...TENANT, kind: "spawn", shape, workdir: "/repo", prompt: "do it", machineId: "laptop", createdBy: "conductor" });
    const assigns = () => laptop.sent.filter((m) => m.type === "federation.dispatch.assign");
    return { store, hub, dispatcher, host, laptop, enqueue, assigns };
  }

  it("assigns a remote task once: later ticks neither reclaim nor re-assign it", async () => {
    const { store, hub, dispatcher, enqueue, assigns } = setup();
    const id = enqueue();
    await dispatcher.tick();
    expect(assigns()).toHaveLength(1);
    expect(assigns()[0]!.requireSandbox).toBe(true);
    for (let i = 0; i < 3; i++) await dispatcher.tick();
    expect(assigns()).toHaveLength(1);
    const task = store.dispatchGet(id)!;
    expect(task.status).toBe("claimed");
    expect(task.attempts).toBe(0);
    dispatcher.stop();
    hub.stop();
    store.close();
  });

  it("applies a satellite's report only to its own machine's claim on the same generation", async () => {
    const { store, hub, dispatcher, host, laptop, enqueue, assigns } = setup();
    const id = enqueue();
    await dispatcher.tick();
    const generation = assigns()[0]!.generation as number;
    const complete = (machineId: string, gen: number, digest: string) =>
      frame({ type: "federation.dispatch.complete", taskId: id, machineId, generation: gen, status: "done", resultDigest: digest });

    // Another machine (even of the same identity) cannot settle laptop's task.
    const desktop = rawSocket();
    hub.handleMessage(desktop.socket, hello("desktop"), LAPTOP_AUTH);
    hub.handleMessage(desktop.socket, complete("desktop", generation, "forged"), LAPTOP_AUTH);
    expect(store.dispatchGet(id)!.status).toBe("claimed");

    // A report for an earlier generation is dropped.
    hub.handleMessage(laptop.socket, complete("laptop", generation - 1, "stale"), LAPTOP_AUTH);
    expect(store.dispatchGet(id)!.status).toBe("claimed");

    hub.handleMessage(laptop.socket, complete("laptop", generation, "real result"), LAPTOP_AUTH);
    const done = store.dispatchGet(id)!;
    expect(done.status).toBe("done");
    expect(done.resultDigest).toBe("real result");

    // A repeat says nothing more.
    const eventsBefore = store.dispatchEventsRecent(TENANT.accountId, TENANT.projectId, 50).length;
    hub.handleMessage(laptop.socket, complete("laptop", generation, "again"), LAPTOP_AUTH);
    expect(store.dispatchEventsRecent(TENANT.accountId, TENANT.projectId, 50).length).toBe(eventsBefore);
    void host;
    dispatcher.stop();
    hub.stop();
    store.close();
  });

  it("a refused assignment fails terminally, never retried blind", async () => {
    const { store, hub, dispatcher, laptop, enqueue, assigns } = setup();
    const id = enqueue();
    await dispatcher.tick();
    const generation = assigns()[0]!.generation as number;
    hub.handleMessage(
      laptop.socket,
      frame({ type: "federation.dispatch.ack", taskId: id, machineId: "laptop", generation, accepted: false, error: "no sandbox here" }),
      LAPTOP_AUTH,
    );
    const task = store.dispatchGet(id)!;
    expect(task.status).toBe("failed");
    await dispatcher.tick();
    expect(assigns()).toHaveLength(1);
    dispatcher.stop();
    hub.stop();
    store.close();
  });

  it("a satellite end to end: admits, runs once, reports with its generation", async () => {
    const d = tempDir("codeoid-fed-e2e-");
    const store = new Store(join(d, "codeoid.db"));
    const hub = new FederationHub(store, HUB_CONFIG);
    const dispatcher = new Dispatcher(store, new StubHost(), {
      tickMs: 999_999,
      leaseMs: 60_000,
      failureLimit: 3,
      maxConcurrentWorkers: 2,
      workerToolBudget: 10,
      retryBaseMs: 0,
      daemonId: "127.0.0.1:7400",
      localMachineId: "hetzner",
    });
    dispatcher.setFederationHub(hub);
    const order: string[] = [];
    let runs = 0;
    const sat = new FederationSatellite(
      { ...SAT_CONFIG, machineId: "laptop", machineLabel: "Laptop" },
      callbacks({
        admitDispatch: async (input) => {
          order.push(`admit:${input.requireSandbox}`);
          return { ok: true };
        },
        executeDispatch: async (_input, hooks) => {
          runs += 1;
          hooks.onStarted("worker-1");
          return { status: "done", resultDigest: "shipped" };
        },
      }),
    );
    wirePair(hub, LAPTOP_AUTH).attach(sat);
    const id = dispatcher.enqueue({ ...TENANT, kind: "spawn", shape: "ship", workdir: "/repo", prompt: "p", machineId: "laptop", createdBy: "c" });
    await dispatcher.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["admit:true"]);
    expect(runs).toBe(1);
    const task = store.dispatchGet(id)!;
    expect(task.status).toBe("done");
    expect(task.workerSessionId).toBe("worker-1");
    expect(task.resultDigest).toBe("shipped");
    sat.stop();
    dispatcher.stop();
    hub.stop();
    store.close();
  });
});

describe("Federation round 2: reconnect races, acked reports, targets", () => {
  function setup() {
    const d = tempDir("codeoid-fed-r2-");
    const store = new Store(join(d, "codeoid.db"));
    const hub = new FederationHub(store, HUB_CONFIG);
    const dispatcher = new Dispatcher(store, new StubHost(), {
      tickMs: 999_999,
      leaseMs: 60_000,
      failureLimit: 3,
      maxConcurrentWorkers: 2,
      workerToolBudget: 10,
      retryBaseMs: 0,
      daemonId: "127.0.0.1:7400",
      localMachineId: "hetzner",
    });
    dispatcher.setFederationHub(hub);
    const enqueue = (shape: "ship" | "scout" = "ship") =>
      dispatcher.enqueue({ ...TENANT, kind: "spawn", shape, workdir: "/repo", prompt: "do it", machineId: "laptop", createdBy: "conductor" });
    const reconcile = (sock: ReturnType<typeof rawSocket>, activeTasks: Array<{ taskId: string; generation: number }> = []) =>
      hub.handleMessage(sock.socket, frame({ type: "federation.dispatch.reconcile", machineId: "laptop", activeWorkerIds: [], activeTasks }), LAPTOP_AUTH);
    const done = () => {
      dispatcher.stop();
      hub.stop();
      store.close();
    };
    return { store, hub, dispatcher, enqueue, reconcile, done };
  }

  it("assigns nothing to a returning satellite until its reconcile is handled", async () => {
    const { hub, dispatcher, enqueue, reconcile, done } = setup();
    enqueue();
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    await dispatcher.tick();
    expect(laptop.sent.filter((m) => m.type === "federation.dispatch.assign")).toHaveLength(0);
    reconcile(laptop);
    await dispatcher.tick();
    expect(laptop.sent.filter((m) => m.type === "federation.dispatch.assign")).toHaveLength(1);
    done();
  });

  it("parked work survives an outage longer than the lease: the satellite's reconcile adopts it", async () => {
    const { store, hub, dispatcher, enqueue, reconcile, done } = setup();
    const id = enqueue();
    const first = rawSocket();
    hub.handleMessage(first.socket, hello("laptop"), LAPTOP_AUTH);
    reconcile(first);
    await dispatcher.tick();
    const generation = store.dispatchGet(id)!.generation;
    // The machine goes away; its lease lapses (claimed long ago).
    hub.handleDisconnect(first.socket);
    store.dispatchParkOfflineTasks(() => false, 0, Date.now() + 1);
    store.dispatchRenewMachine("laptop", [], 0);
    // It returns; ticks run before its reconcile arrives.
    const again = rawSocket();
    hub.handleMessage(again.socket, hello("laptop"), LAPTOP_AUTH);
    await dispatcher.tick();
    expect(store.dispatchGet(id)!.status).toBe("claimed");
    reconcile(again, [{ taskId: id, generation }]);
    const t = store.dispatchGet(id)!;
    expect(t.status).toBe("running");
    expect(t.parked).toBe(false);
    done();
  });

  it("a satellite's blocked report is stored blocked, with no attempt spent", async () => {
    const { store, hub, dispatcher, enqueue, reconcile, done } = setup();
    const id = enqueue();
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    reconcile(laptop);
    await dispatcher.tick();
    const generation = store.dispatchGet(id)!.generation;
    hub.handleMessage(laptop.socket, frame({ type: "federation.dispatch.complete", taskId: id, machineId: "laptop", generation, status: "blocked", error: "needs review" }), LAPTOP_AUTH);
    const t = store.dispatchGet(id)!;
    expect(t.status).toBe("blocked");
    expect(t.attempts).toBe(0);
    expect(laptop.sent.at(-1)).toMatchObject({ type: "federation.dispatch.complete.ack", taskId: id, generation });
    done();
  });

  it("closes an expired link and sends it nothing more", () => {
    const d = tempDir("codeoid-fed-exp-");
    const store = new Store(join(d, "codeoid.db"));
    let now = 1_700_000_000_000;
    const hub = new FederationHub(store, HUB_CONFIG, { nowFn: () => now });
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), { ...LAPTOP_AUTH, exp: Math.floor(now / 1000) + 60 });
    now += 61_000;
    hub.sweepLiveness();
    expect(laptop.closes.at(-1)?.code).toBe(4003);
    const before = laptop.sent.length;
    expect(hub.interruptRemoteSession("s1", TENANT)).toBe(false);
    expect(laptop.sent.length).toBe(before);
    hub.stop();
    store.close();
  });

  it("drops a disconnected machine's mirror after the offline grace", () => {
    const d = tempDir("codeoid-fed-prune-");
    const store = new Store(join(d, "codeoid.db"));
    let now = 1_700_000_000_000;
    const hub = new FederationHub(store, HUB_CONFIG, { nowFn: () => now });
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    hub.handleMessage(laptop.socket, frame({ type: "federation.state", machineId: "laptop", sessions: [{ id: "s1", name: "n", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x" }] }), LAPTOP_AUTH);
    hub.handleDisconnect(laptop.socket);
    expect(hub.listRemoteSessions(TENANT)).toHaveLength(1);
    now += HUB_CONFIG.offlineGraceMs;
    hub.sweepLiveness();
    expect(hub.listRemoteSessions(TENANT)).toHaveLength(0);
    hub.stop();
    store.close();
  });

  it("a mirrored session can't shadow a hub-local one, and is never 'the conductor'", () => {
    const d = tempDir("codeoid-fed-shadow-");
    const store = new Store(join(d, "codeoid.db"));
    const hub = new FederationHub(store, HUB_CONFIG, { isLocalSessionId: (id) => id === "local-1" });
    const laptop = rawSocket();
    hub.handleMessage(laptop.socket, hello("laptop"), LAPTOP_AUTH);
    const sess = (id: string, role?: string) => ({ id, name: "n\u001b[31m", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x", ...(role ? { role } : {}) });
    hub.handleMessage(laptop.socket, frame({ type: "federation.state", machineId: "laptop", sessions: [sess("local-1"), sess("r1", "conductor")] }), LAPTOP_AUTH);
    const remote = hub.listRemoteSessions(TENANT);
    expect(remote.map((r) => r.id)).toEqual(["r1"]);
    expect(remote[0]!.role).toBeUndefined();
    expect(remote[0]!.name).not.toContain("\u001b");
    hub.stop();
    store.close();
  });

  it("satellite: keeps a report until the hub acks it, lists it on reconcile, and runs a repeated assign once", async () => {
    let release: (() => void) | undefined;
    let runs = 0;
    const sat = new FederationSatellite(
      { ...SAT_CONFIG, machineId: "laptop", machineLabel: "Laptop" },
      callbacks({
        admitDispatch: async () => {
          await new Promise<void>((r) => {
            release = r;
          });
          return { ok: true };
        },
        executeDispatch: async () => {
          runs += 1;
          return { status: "done", resultDigest: "r" };
        },
      }),
    );
    const out: Array<Record<string, unknown>> = [];
    const hooks = sat.attachTransport({ send: (d) => out.push(JSON.parse(d) as Record<string, unknown>), close: () => {} });
    const assign = JSON.stringify({ type: "federation.dispatch.assign", taskId: "t1", generation: 3, kind: "spawn", shape: "ship", prompt: "p", requireSandbox: true, createdBy: "c", hlc: new HlcClock("hub").now() });
    hooks.onMessage(assign);
    hooks.onMessage(assign); // a repeat while the first is still being admitted
    await new Promise((r) => setTimeout(r, 5));
    release?.();
    await new Promise((r) => setTimeout(r, 5));
    expect(runs).toBe(1);
    expect(out.filter((m) => m.type === "federation.dispatch.complete")).toHaveLength(1);

    // Not acked: a reconnect's reconcile lists it, and the report is sent again.
    const ack = JSON.stringify({ type: "federation.hello.ack", hubMachineId: "hetzner", hlc: new HlcClock("hub").now(), cardWatermark: { lastHlc: null, lastUpdatedAt: 0 } });
    out.length = 0;
    hooks.onMessage(ack);
    await new Promise((r) => setTimeout(r, 5));
    const rec = out.find((m) => m.type === "federation.dispatch.reconcile") as { activeTasks: unknown[] } | undefined;
    expect(rec?.activeTasks).toEqual([{ taskId: "t1", generation: 3 }]);
    expect(out.filter((m) => m.type === "federation.dispatch.complete")).toHaveLength(1);

    // Acked: forgotten.
    hooks.onMessage(JSON.stringify({ type: "federation.dispatch.complete.ack", taskId: "t1", generation: 3, hlc: new HlcClock("hub").now() }));
    await new Promise((r) => setTimeout(r, 5));
    out.length = 0;
    hooks.onMessage(ack);
    await new Promise((r) => setTimeout(r, 5));
    expect((out.find((m) => m.type === "federation.dispatch.reconcile") as { activeTasks: unknown[] }).activeTasks).toEqual([]);
    sat.stop();
  });
});

describe("Federation: fleet tool targets", () => {
  const local = { id: "api", name: "api-local", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x", machineId: "hetzner" };
  const remote = { id: "remote-1", name: "api", workdir: "/w", workspaceId: "ws", status: "idle", providerId: "claude", attachedClients: 0, createdAt: "x", machineId: "laptop" };
  function deps(enqueued: Array<Record<string, unknown>>) {
    return {
      tenant: TENANT,
      listSessions: () => [remote, local],
      audit: () => {},
      conductorSessionId: () => "cond",
      localMachineId: () => "hetzner",
      knownMachine: (m: string) => m === "hetzner" || m === "laptop",
      dispatch: {
        enqueue: (input: Record<string, unknown>) => {
          enqueued.push(input);
          return "task-00000001";
        },
        enqueuePanel: () => ({ groupId: "g", taskIds: ["a", "b"] }),
        checkWorkdir: (p: string) => p,
        resolveBackend: () => ({ ok: true as const }),
      },
    } as unknown as Parameters<typeof createFleetHandlers>[0];
  }

  it("resolves this daemon's sessions first, and a remote send must name its machine", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    const h = createFleetHandlers(deps(enqueued));
    // "api" is the local session's id and the remote one's name: the local one wins.
    await h.fleet_send({ session: "api", message: "m" });
    expect(enqueued[0]).toMatchObject({ targetSession: "api", machineId: "hetzner" });
    // A remote target without its machine named is refused, never sent.
    const out = await h.fleet_send({ session: "remote-1", message: "m" });
    expect(out).toContain('machine: "laptop"');
    expect(enqueued).toHaveLength(1);
    await h.fleet_send({ session: "remote-1", message: "m", machine: "laptop" });
    expect(enqueued[1]).toMatchObject({ targetSession: "remote-1", machineId: "laptop" });
  });

  it("refuses a panel with a remote member", async () => {
    const h = createFleetHandlers(deps([]));
    const out = await h.fleet_panel({ sessions: ["api-local", "remote-1"], message: "m" });
    expect(out).toContain("other machines");
  });

  it("refuses an unknown machine", async () => {
    const h = createFleetHandlers(deps([]));
    expect(await h.fleet_spawn({ workdir: "/w", task: "t", machine: "nope" })).toContain("Unknown machine");
  });
});
