/**
 * FederationHub — runs on the hub daemon (`federation.role === "hub"`).
 *
 * Accepts outbound WebSocket connections from satellites on `/federation`,
 * authenticates them via ZeroID (`fleet:replicate` scope, L1 floor), maintains
 * the machine roster + session mirror, mirrors session cards/facts, scatters
 * recall/machine_map requests with deadlines, and coordinates federated
 * dispatch + reconcile-on-return (docs/federation-design.md).
 */

import { randomUUID } from "node:crypto";
import type { Store, MachineRow } from "../store.js";
import type { SessionCardStore } from "../memory/cards.js";
import { HlcClock } from "../hlc.js";
import type {
  MachineCapabilitiesWire,
  MachineStatus,
  MachineTrustLevel,
  MachineWire,
} from "../../protocol/types.js";
import {
  satelliteInboundSchema,
  type FederatedSessionRecord,
  type HubOutboundMsg,
  type MachineMapReport,
  type MachineMapWorkspace,
  type RemoteRecallHit,
  type SatelliteInboundMsg,
  type ScatterRecallResult,
  type UnavailableMachine,
} from "./types.js";

export interface SatelliteSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface HubDispatchCallbacks {
  /** Called when a satellite reports completion of a federated dispatch task. */
  onDispatchComplete(input: {
    taskId: string;
    machineId: string;
    status: "done" | "failed" | "blocked";
    resultDigest?: string;
    error?: string;
    workerSessionId?: string;
  }): void;
  /** Called when a satellite acknowledges a dispatch assignment. */
  onDispatchAck(input: {
    taskId: string;
    machineId: string;
    accepted: boolean;
    workerSessionId?: string;
    error?: string;
  }): void;
  /** Called when a satellite reconnects and reports its surviving worker session IDs (§8.1). */
  onReconcileReturn(machineId: string, activeWorkerIds: string[]): void;
}

export interface FederationHubConfig {
  machineId: string;
  machineLabel: string;
  staleGraceMs: number;
  offlineGraceMs: number;
  recallTimeoutMs: number;
  capabilities?: MachineCapabilitiesWire;
}

interface LiveSatellite {
  machineId: string;
  label: string;
  identitySub: string;
  trustLevel: MachineTrustLevel;
  socket: SatelliteSocket;
  lastSeenAt: number;
  capabilities?: MachineCapabilitiesWire;
  status: MachineStatus;
}

interface PendingRecall {
  resolve: (hits: RemoteRecallHit[]) => void;
  timer: ReturnType<typeof setTimeout>;
  machineId: string;
}

interface PendingMachineMap {
  resolve: (workspaces: MachineMapWorkspace[], activeSessions: number, runningSessions: number) => void;
  timer: ReturnType<typeof setTimeout>;
  machineId: string;
}

export class FederationHub {
  #store: Store;
  #cards?: SessionCardStore;
  #config: FederationHubConfig;
  #hlc: HlcClock;
  #satellites = new Map<string, LiveSatellite>();
  #socketToMachine = new Map<SatelliteSocket, string>();
  #remoteSessions = new Map<string, Map<string, FederatedSessionRecord>>();
  #pendingRecalls = new Map<string, PendingRecall>();
  #pendingMachineMaps = new Map<string, PendingMachineMap>();
  #livenessTimer?: ReturnType<typeof setInterval>;
  #onMachineChange?: (machine: MachineWire) => void;
  #dispatchCallbacks?: HubDispatchCallbacks;
  #nowFn: () => number;

  constructor(
    store: Store,
    config: FederationHubConfig,
    opts?: {
      cards?: SessionCardStore;
      onMachineChange?: (machine: MachineWire) => void;
      dispatchCallbacks?: HubDispatchCallbacks;
      nowFn?: () => number;
    },
  ) {
    this.#store = store;
    this.#cards = opts?.cards;
    this.#config = config;
    this.#hlc = new HlcClock(config.machineId, opts?.nowFn);
    this.#onMachineChange = opts?.onMachineChange;
    this.#dispatchCallbacks = opts?.dispatchCallbacks;
    this.#nowFn = opts?.nowFn ?? (() => Date.now());

    // Register the hub itself in the machines table so single-hub and
    // multi-machine views share one uniform roster (§14.2).
    this.#store.upsertMachine({
      id: config.machineId,
      label: config.machineLabel,
      role: "hub",
      trustLevel: "L1",
      lastSeenAt: this.#nowFn(),
      capabilities: config.capabilities as Record<string, unknown> | undefined,
    });
  }

  get machineId(): string {
    return this.#config.machineId;
  }

  get hlc(): HlcClock {
    return this.#hlc;
  }

  setDispatchCallbacks(callbacks: HubDispatchCallbacks): void {
    this.#dispatchCallbacks = callbacks;
  }

  setOnMachineChange(cb: (machine: MachineWire) => void): void {
    this.#onMachineChange = cb;
  }

  startLivenessSweep(intervalMs = 10_000): void {
    if (this.#livenessTimer) return;
    this.#livenessTimer = setInterval(() => {
      this.sweepLiveness();
    }, intervalMs);
    this.#livenessTimer.unref?.();
  }

  stop(): void {
    if (this.#livenessTimer) {
      clearInterval(this.#livenessTimer);
      this.#livenessTimer = undefined;
    }
    for (const p of this.#pendingRecalls.values()) {
      clearTimeout(p.timer);
      p.resolve([]);
    }
    this.#pendingRecalls.clear();
    for (const p of this.#pendingMachineMaps.values()) {
      clearTimeout(p.timer);
      p.resolve([], 0, 0);
    }
    this.#pendingMachineMaps.clear();
    for (const sat of this.#satellites.values()) {
      try {
        sat.socket.close(1001, "Hub shutting down");
      } catch {
        // ignore close errors
      }
    }
    this.#satellites.clear();
    this.#socketToMachine.clear();
  }

  /** Compute honest liveness state from lastSeenAt (§14.3). */
  computeStatus(machine: Pick<MachineRow, "id" | "role" | "lastSeenAt">): MachineStatus {
    if (machine.id === this.#config.machineId || machine.role === "hub") {
      return "live";
    }
    const sat = this.#satellites.get(machine.id);
    if (!sat) return "offline";
    const age = this.#nowFn() - (machine.lastSeenAt ?? sat.lastSeenAt);
    if (age >= this.#config.offlineGraceMs) return "offline";
    if (age >= this.#config.staleGraceMs) return "stale";
    return "live";
  }

  isMachineLive(machineId: string): boolean {
    if (machineId === this.#config.machineId) return true;
    const row = this.#store.getMachine(machineId);
    if (!row) return false;
    return this.computeStatus(row) === "live";
  }

  /** Periodic sweep to emit stale/offline transitions on missed heartbeats. */
  sweepLiveness(): void {
    const now = this.#nowFn();
    for (const [id, sat] of this.#satellites) {
      const age = now - sat.lastSeenAt;
      const next: MachineStatus =
        age >= this.#config.offlineGraceMs
          ? "offline"
          : age >= this.#config.staleGraceMs
            ? "stale"
            : "live";
      if (next !== sat.status) {
        sat.status = next;
        const wire = this.getMachineWire(id);
        if (wire) this.#onMachineChange?.(wire);
      }
    }
  }

  /** Handle an incoming raw WebSocket frame from an authenticated satellite. */
  handleMessage(
    socket: SatelliteSocket,
    raw: string,
    auth: { sub: string; trustLevel?: MachineTrustLevel },
  ): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = satelliteInboundSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    const msg: SatelliteInboundMsg = parsed.data;
    this.#hlc.receive(msg.hlc);

    switch (msg.type) {
      case "federation.hello": {
        const now = this.#nowFn();
        const trustLevel: MachineTrustLevel = auth.trustLevel ?? "L1";
        // Replace any prior socket for this machineId
        const existing = this.#satellites.get(msg.machineId);
        if (existing && existing.socket !== socket) {
          this.#socketToMachine.delete(existing.socket);
          try {
            existing.socket.close(1000, "Superseded by new connection");
          } catch {
            // ignore
          }
        }
        const sat: LiveSatellite = {
          machineId: msg.machineId,
          label: msg.label,
          identitySub: auth.sub,
          trustLevel,
          socket,
          lastSeenAt: now,
          capabilities: msg.capabilities,
          status: "live",
        };
        this.#satellites.set(msg.machineId, sat);
        this.#socketToMachine.set(socket, msg.machineId);

        this.#store.upsertMachine({
          id: msg.machineId,
          label: msg.label,
          identitySub: auth.sub,
          trustLevel,
          role: "satellite",
          lastSeenAt: now,
          bootId: msg.bootId,
          capabilities: msg.capabilities as Record<string, unknown> | undefined,
        });

        const watermark = this.#cards?.getMachineWatermark(msg.machineId) ?? {
          lastHlc: null,
          lastUpdatedAt: 0,
        };
        this.#send(socket, {
          type: "federation.hello.ack",
          hubMachineId: this.#config.machineId,
          hlc: this.#hlc.now(),
          cardWatermark: watermark,
        });

        const wire = this.getMachineWire(msg.machineId);
        if (wire) this.#onMachineChange?.(wire);
        break;
      }

      case "federation.heartbeat": {
        const now = this.#nowFn();
        const sat = this.#satellites.get(msg.machineId);
        if (!sat || sat.socket !== socket) return;
        const prevStatus = sat.status;
        sat.lastSeenAt = now;
        sat.status = "live";
        this.#store.touchMachine(msg.machineId, now);
        if (prevStatus !== "live") {
          const wire = this.getMachineWire(msg.machineId);
          if (wire) this.#onMachineChange?.(wire);
        }
        break;
      }

      case "federation.state": {
        const now = this.#nowFn();
        const sat = this.#satellites.get(msg.machineId);
        if (!sat || sat.socket !== socket) return;
        sat.lastSeenAt = now;
        sat.status = "live";
        this.#store.touchMachine(msg.machineId, now);

        const sessionMap = new Map<string, FederatedSessionRecord>();
        for (const s of msg.sessions) {
          sessionMap.set(s.id, {
            ...s,
            machineId: msg.machineId,
            machineLabel: sat.label,
          });
        }
        this.#remoteSessions.set(msg.machineId, sessionMap);

        const wire = this.getMachineWire(msg.machineId);
        if (wire) this.#onMachineChange?.(wire);
        break;
      }

      case "federation.cards.sync": {
        const sat = this.#satellites.get(msg.machineId);
        if (!sat || sat.socket !== socket || !this.#cards) return;
        let maxUpdatedAt = 0;
        let maxHlc: string | null = null;
        for (const card of msg.cards) {
          this.#cards.upsertCard({
            ...card,
            machineId: msg.machineId,
          });
          if (card.updatedAt > maxUpdatedAt) {
            maxUpdatedAt = card.updatedAt;
            if (card.hlc) maxHlc = card.hlc;
          }
        }
        for (const fact of msg.facts) {
          this.#cards.upsertMirroredFact({
            ...fact,
            machineId: msg.machineId,
          });
        }
        if (maxUpdatedAt > 0) {
          this.#cards.setMachineWatermark(msg.machineId, maxUpdatedAt, maxHlc);
        }
        break;
      }

      case "federation.recall.result": {
        const pending = this.#pendingRecalls.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.#pendingRecalls.delete(msg.requestId);
          pending.resolve(msg.hits);
        }
        break;
      }

      case "federation.dispatch.ack": {
        this.#dispatchCallbacks?.onDispatchAck({
          taskId: msg.taskId,
          machineId: msg.machineId,
          accepted: msg.accepted,
          workerSessionId: msg.workerSessionId,
          error: msg.error,
        });
        break;
      }

      case "federation.dispatch.complete": {
        this.#dispatchCallbacks?.onDispatchComplete({
          taskId: msg.taskId,
          machineId: msg.machineId,
          status: msg.status,
          resultDigest: msg.resultDigest,
          error: msg.error,
          workerSessionId: msg.workerSessionId,
        });
        break;
      }

      case "federation.dispatch.reconcile": {
        this.#dispatchCallbacks?.onReconcileReturn(msg.machineId, msg.activeWorkerIds);
        break;
      }

      case "federation.machine_map.result": {
        const pending = this.#pendingMachineMaps.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.#pendingMachineMaps.delete(msg.requestId);
          pending.resolve(msg.workspaces, msg.activeSessions, msg.runningSessions);
        }
        break;
      }
    }
  }

  /** Handle a satellite WebSocket closing. */
  handleDisconnect(socket: SatelliteSocket): void {
    const machineId = this.#socketToMachine.get(socket);
    if (!machineId) return;
    this.#socketToMachine.delete(socket);
    const sat = this.#satellites.get(machineId);
    if (sat && sat.socket === socket) {
      this.#satellites.delete(machineId);
      const wire = this.getMachineWire(machineId);
      if (wire) this.#onMachineChange?.(wire);
    }
  }

  /** Revoke a machine by its ZeroID subject (§5 cascading kill-switch). */
  revokeByIdentitySub(identitySub: string): string[] {
    const revoked: string[] = [];
    for (const [machineId, sat] of this.#satellites) {
      if (sat.identitySub === identitySub) {
        revoked.push(machineId);
        this.#socketToMachine.delete(sat.socket);
        this.#satellites.delete(machineId);
        this.#remoteSessions.delete(machineId);
        try {
          sat.socket.close(4003, "Identity revoked");
        } catch {
          // ignore
        }
        const wire = this.getMachineWire(machineId);
        if (wire) this.#onMachineChange?.(wire);
      }
    }
    return revoked;
  }

  getMachineWire(machineId: string, localSessionCount = 0): MachineWire | null {
    const row = this.#store.getMachine(machineId);
    if (!row) return null;
    let caps: MachineCapabilitiesWire | undefined;
    if (row.capabilities) {
      try {
        caps = JSON.parse(row.capabilities) as MachineCapabilitiesWire;
      } catch {
        // ignore
      }
    }
    const status = this.computeStatus(row);
    const sessionCount =
      row.id === this.#config.machineId
        ? localSessionCount
        : (this.#remoteSessions.get(row.id)?.size ?? 0);
    return {
      id: row.id,
      label: row.label,
      role: row.role,
      ...(row.identitySub ? { identitySub: row.identitySub } : {}),
      ...(row.trustLevel ? { trustLevel: row.trustLevel } : {}),
      status,
      ...(row.lastSeenAt !== null ? { lastSeenAt: row.lastSeenAt } : {}),
      ...(caps ? { capabilities: caps } : {}),
      sessionCount,
    };
  }

  listMachineWires(localSessionCount = 0): MachineWire[] {
    return this.#store
      .listMachines()
      .map((r) => this.getMachineWire(r.id, localSessionCount))
      .filter((m): m is MachineWire => m !== null);
  }

  /** All sessions mirrored from satellites (including stale/offline ones, §14.3). */
  listRemoteSessions(machineFilter?: string): FederatedSessionRecord[] {
    const out: FederatedSessionRecord[] = [];
    for (const [mId, sessions] of this.#remoteSessions) {
      if (machineFilter && mId !== machineFilter) continue;
      for (const s of sessions.values()) {
        out.push(s);
      }
    }
    return out;
  }

  /** Find which machine owns a remote session id, if any. */
  findRemoteSession(sessionId: string): FederatedSessionRecord | null {
    for (const sessions of this.#remoteSessions.values()) {
      const hit = sessions.get(sessionId);
      if (hit) return hit;
    }
    return null;
  }

  /** Send a dispatch task to a connected satellite (§8). */
  assignDispatch(
    machineId: string,
    task: {
      taskId: string;
      kind: "send" | "spawn";
      shape: "ship" | "scout";
      targetSession?: string;
      workdir?: string;
      prompt: string;
      provider?: string;
      model?: string;
      workstream?: string;
    },
  ): boolean {
    const sat = this.#satellites.get(machineId);
    if (!sat || sat.status === "offline") return false;
    this.#send(sat.socket, {
      type: "federation.dispatch.assign",
      ...task,
      hlc: this.#hlc.now(),
    });
    return true;
  }

  /** Forward an interrupt to the satellite owning a remote session. */
  interruptRemoteSession(sessionId: string): boolean {
    const session = this.findRemoteSession(sessionId);
    if (!session) return false;
    const sat = this.#satellites.get(session.machineId);
    if (!sat || sat.status === "offline") return false;
    this.#send(sat.socket, {
      type: "federation.interrupt",
      sessionId,
      hlc: this.#hlc.now(),
    });
    return true;
  }

  /**
   * Scatter-gather recall across all live satellites with a strict deadline
   * (§7). Offline/stale/timed-out satellites are explicitly reported in
   * `unavailableMachines` rather than silently omitted.
   */
  async scatterRecall(opts: {
    query: string;
    limit: number;
    workspaceId?: string;
    gitAlias?: string;
    machineId?: string;
    timeoutMs?: number;
  }): Promise<ScatterRecallResult> {
    const timeoutMs = opts.timeoutMs ?? this.#config.recallTimeoutMs;
    const machines = this.listMachineWires();
    const unavailableMachines: UnavailableMachine[] = [];
    const promises: Promise<RemoteRecallHit[]>[] = [];

    for (const m of machines) {
      if (m.id === this.#config.machineId || m.role === "hub") continue;
      if (opts.machineId && m.id !== opts.machineId) continue;

      const sat = this.#satellites.get(m.id);
      if (!sat || m.status === "offline") {
        unavailableMachines.push({ machineId: m.id, label: m.label, reason: "offline" });
        continue;
      }

      const requestId = randomUUID();
      const p = new Promise<RemoteRecallHit[]>((resolve) => {
        const timer = setTimeout(() => {
          this.#pendingRecalls.delete(requestId);
          unavailableMachines.push({ machineId: m.id, label: m.label, reason: "timeout" });
          resolve([]);
        }, timeoutMs);
        this.#pendingRecalls.set(requestId, { resolve, timer, machineId: m.id });
      });

      this.#send(sat.socket, {
        type: "federation.recall.request",
        requestId,
        hlc: this.#hlc.now(),
        query: opts.query,
        limit: opts.limit,
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.gitAlias ? { gitAlias: opts.gitAlias } : {}),
      });
      promises.push(p);
    }

    const perMachine = await Promise.all(promises);
    const hits = perMachine.flat();
    return { hits, unavailableMachines };
  }

  /** Scatter machine_map across all machines (F4). */
  async scatterMachineMap(timeoutMs = 1500): Promise<MachineMapReport[]> {
    const machines = this.listMachineWires();
    const reports: MachineMapReport[] = [];
    const promises: Promise<void>[] = [];

    for (const m of machines) {
      if (m.id === this.#config.machineId || m.role === "hub") continue;
      const sat = this.#satellites.get(m.id);
      if (!sat || m.status === "offline") {
        const cachedSessions = Array.from(this.#remoteSessions.get(m.id)?.values() ?? []);
        reports.push({
          machine: m,
          workspaces: [],
          activeSessions: cachedSessions.length,
          runningSessions: 0,
        });
        continue;
      }

      const requestId = randomUUID();
      const p = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.#pendingMachineMaps.delete(requestId);
          reports.push({
            machine: { ...m, status: "stale" },
            workspaces: [],
            activeSessions: m.sessionCount ?? 0,
            runningSessions: 0,
          });
          resolve();
        }, timeoutMs);
        this.#pendingMachineMaps.set(requestId, {
          resolve: (workspaces, activeSessions, runningSessions) => {
            reports.push({ machine: m, workspaces, activeSessions, runningSessions });
            resolve();
          },
          timer,
          machineId: m.id,
        });
      });

      this.#send(sat.socket, {
        type: "federation.machine_map.request",
        requestId,
        hlc: this.#hlc.now(),
      });
      promises.push(p);
    }

    await Promise.all(promises);
    return reports;
  }

  #send(socket: SatelliteSocket, msg: HubOutboundMsg): void {
    try {
      socket.send(JSON.stringify(msg));
    } catch {
      // socket may have closed concurrently
    }
  }
}
