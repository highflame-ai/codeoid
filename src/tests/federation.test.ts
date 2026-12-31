import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../daemon/store.js";
import { SessionCardStore } from "../daemon/memory/cards.js";
import { DaemonServer } from "../daemon/server.js";
import { mintLocalToken } from "../daemon/local-auth.js";
import { FederationHub, type SatelliteSocket } from "../daemon/federation/hub.js";
import { FederationSatellite } from "../daemon/federation/satellite.js";
import { HlcClock, compareHlc } from "../daemon/hlc.js";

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

/** In-memory bidirectional pipe between FederationHub and FederationSatellite. */
function wirePair(
  hub: FederationHub,
  auth: { sub: string; trustLevel?: "L0" | "L1" | "L2" },
) {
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

    const changes: string[] = [];
    const hub = new FederationHub(
      store,
      {
        machineId: "hetzner",
        machineLabel: "Hetzner",
        staleGraceMs: 30_000,
        offlineGraceMs: 90_000,
        recallTimeoutMs: 500,
      },
      {
        nowFn: () => now,
        onMachineChange: (m) => changes.push(`${m.id}:${m.status}`),
      },
    );

    const sat = new FederationSatellite(
      {
        machineId: "laptop",
        machineLabel: "MacBook Pro",
        bootId: "boot-1",
        upstreamUrl: "https://hub.example.com",
        heartbeatIntervalMs: 60_000,
        getToken: () => "tok",
      },
      {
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
        getActiveWorkerIds: () => [],
        recallLocal: async () => [],
        executeDispatch: async () => ({ status: "done" }),
        interruptSession: async () => {},
        buildMachineMap: async () => ({ workspaces: [], activeSessions: 1, runningSessions: 1 }),
      },
    );

    const pair = wirePair(hub, { sub: "wimse://laptop", trustLevel: "L1" });
    pair.attach(sat);

    // Hub sees both itself and the satellite, plus the replicated session
    const machines = hub.listMachineWires(2);
    expect(machines.map((m) => m.id)).toEqual(["hetzner", "laptop"]);
    expect(machines[1]!.status).toBe("live");
    expect(machines[1]!.trustLevel).toBe("L1");
    expect(hub.listRemoteSessions().map((s) => s.id)).toEqual(["sess-laptop-1"]);

    // Advance time past staleGraceMs -> sweepLiveness marks laptop stale
    now += 35_000;
    hub.sweepLiveness();
    expect(hub.listMachineWires().find((m) => m.id === "laptop")?.status).toBe("stale");

    // Advance time past offlineGraceMs -> sweepLiveness marks laptop offline
    now += 60_000;
    hub.sweepLiveness();
    expect(hub.listMachineWires().find((m) => m.id === "laptop")?.status).toBe("offline");

    // Re-heartbeat brings it back to live
    sat.pushState();
    expect(hub.listMachineWires().find((m) => m.id === "laptop")?.status).toBe("live");

    // Cascading revocation by ZeroID identitySub drops laptop and its sessions
    const revoked = hub.revokeByIdentitySub("wimse://laptop");
    expect(revoked).toEqual(["laptop"]);
    expect(hub.listRemoteSessions()).toHaveLength(0);
    expect(hub.listMachineWires().find((m) => m.id === "laptop")?.status).toBe("offline");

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

    const hub = new FederationHub(
      hubStore,
      {
        machineId: "hetzner",
        machineLabel: "Hetzner",
        staleGraceMs: 45_000,
        offlineGraceMs: 120_000,
        recallTimeoutMs: 100,
      },
      { cards: hubCards },
    );

    const sat = new FederationSatellite(
      {
        machineId: "laptop",
        machineLabel: "Laptop",
        bootId: "b1",
        upstreamUrl: "https://hub.example.com",
        heartbeatIntervalMs: 60_000,
        getToken: () => "t",
      },
      {
        listLocalSessions: () => [],
        getActiveWorkerIds: () => [],
        recallLocal: async ({ query }) => [
          {
            episodeId: "ep-laptop-1",
            sessionId: "sess-card-1",
            workspaceId: "ws-1",
            machineId: "laptop",
            machineLabel: "Laptop",
            summary: `Matched ${query} on laptop`,
            kind: "assistant",
            score: 0.9,
            createdAt: 2000,
          },
        ],
        executeDispatch: async () => ({ status: "done" }),
        interruptSession: async () => {},
        buildMachineMap: async () => ({ workspaces: [], activeSessions: 0, runningSessions: 0 }),
      },
      satCards,
    );

    wirePair(hub, { sub: "wimse://laptop" }).attach(sat);

    // Card was mirrored to hub with watermark updated
    const mirrored = hubCards.getCard("sess-card-1");
    expect(mirrored?.machineId).toBe("laptop");
    expect(mirrored?.gitAlias).toBe("github.com/highflame-ai/codeoid");
    expect(hubCards.getMachineWatermark("laptop").lastUpdatedAt).toBe(2000);

    // Register an offline second satellite to verify explicit gap labeling
    hubStore.upsertMachine({
      id: "mac-mini",
      label: "Mac Mini",
      role: "satellite",
      lastSeenAt: 1000,
    });

    const recall = await hub.scatterRecall({ query: "federation", limit: 5 });
    expect(recall.hits).toHaveLength(1);
    expect(recall.hits[0]!.episodeId).toBe("ep-laptop-1");
    expect(recall.unavailableMachines).toEqual([
      { machineId: "mac-mini", label: "Mac Mini", reason: "offline" },
    ]);

    sat.stop();
    hub.stop();
    hubStore.close();
  });

  it("F3: park-while-offline preserves attempts, and reconcile-on-return adopts live workers & blocks missing ship", () => {
    const d = tempDir("codeoid-fed-f3-");
    const store = new Store(join(d, "dispatch.db"));
    const now = 1_700_000_000_000;

    store.dispatchEnqueue({
      id: "task-ship-survives",
      accountId: "acc",
      projectId: "proj",
      kind: "spawn",
      shape: "ship",
      workdir: "/repo",
      prompt: "ship 1",
      failureLimit: 2,
      createdBy: "conductor",
      machineId: "laptop",
      now,
    });
    store.dispatchEnqueue({
      id: "task-ship-lost",
      accountId: "acc",
      projectId: "proj",
      kind: "spawn",
      shape: "ship",
      workdir: "/repo",
      prompt: "ship 2",
      failureLimit: 2,
      createdBy: "conductor",
      machineId: "laptop",
      now: now + 1,
    });
    store.dispatchEnqueue({
      id: "task-scout-lost",
      accountId: "acc",
      projectId: "proj",
      kind: "spawn",
      shape: "scout",
      workdir: "/repo",
      prompt: "scout 1",
      failureLimit: 2,
      createdBy: "conductor",
      machineId: "laptop",
      now: now + 2,
    });

    // Hub local claim must NOT steal tasks pinned to "laptop"
    expect(store.dispatchClaimNext("hub-boot", now, [], undefined, "hetzner")).toBeNull();

    // Claim for laptop and mark running
    const c1 = store.dispatchClaimForMachine("laptop", now)!;
    store.dispatchMarkRunning(c1.id, c1.generation, "worker-alive", now);

    // Park while laptop is offline: attempts MUST remain 0!
    const parked = store.dispatchParkOfflineTasks(() => false, 1000, now + 5000);
    expect(parked).toHaveLength(1);
    expect(parked[0]!.attempts).toBe(0);
    expect(parked[0]!.parked).toBe(true);

    // Re-claim all 3 so we can test reconcile-on-return
    const t1 = store.dispatchClaimForMachine("laptop", now + 6000)!;
    const t2 = store.dispatchClaimForMachine("laptop", now + 6000)!;
    const t3 = store.dispatchClaimForMachine("laptop", now + 6000)!;
    store.dispatchMarkRunning(t1.id, t1.generation, "worker-alive", now + 6000);
    store.dispatchMarkRunning(t2.id, t2.generation, "worker-dead-ship", now + 6000);
    store.dispatchMarkRunning(t3.id, t3.generation, "worker-dead-scout", now + 6000);

    const rec = store.dispatchReconcileMachine("laptop", ["worker-alive"], now + 7000);
    expect(rec.adopted.map((r) => r.id)).toEqual([t1.id]);
    expect(rec.blocked.map((r) => r.id)).toEqual([t2.id]); // ship with missing worker -> blocked!
    expect(rec.requeued.map((r) => r.id)).toEqual([t3.id]); // scout with missing worker -> requeued (attempts=1)
    expect(rec.requeued[0]!.attempts).toBe(1);

    store.close();
  });

  it("F4: scatterMachineMap aggregates live workspace topology and offline placeholders", async () => {
    const d = tempDir("codeoid-fed-f4-");
    const store = new Store(join(d, "map.db"));
    const hub = new FederationHub(store, {
      machineId: "hetzner",
      machineLabel: "Hetzner",
      staleGraceMs: 45_000,
      offlineGraceMs: 120_000,
      recallTimeoutMs: 500,
    });

    const sat = new FederationSatellite(
      {
        machineId: "laptop",
        machineLabel: "Laptop",
        bootId: "b1",
        upstreamUrl: "https://hub.example.com",
        heartbeatIntervalMs: 60_000,
        getToken: () => "t",
      },
      {
        listLocalSessions: () => [],
        getActiveWorkerIds: () => [],
        recallLocal: async () => [],
        executeDispatch: async () => ({ status: "done" }),
        interruptSession: async () => {},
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
      },
    );

    wirePair(hub, { sub: "wimse://laptop" }).attach(sat);
    const reports = await hub.scatterMachineMap(500);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.machine.id).toBe("laptop");
    expect(reports[0]!.workspaces[0]!.gitAlias).toBe("github.com/highflame-ai/codeoid");
    expect(reports[0]!.runningSessions).toBe(1);

    // HLC ordering check
    expect(compareHlc(hub.hlc.now(), hub.hlc.now())).toBe(-1);

    sat.stop();
    hub.stop();
    store.close();
  });
});
