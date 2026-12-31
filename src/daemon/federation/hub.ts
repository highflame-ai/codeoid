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
  type FederationTenant,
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

/**
 * What the hub knows about a satellite link: from its verified token, never
 * from a frame. `machineId` claims are bound to `sub` and to the tenant.
 */
export interface FederationLinkAuth extends FederationTenant {
  sub: string;
  trustLevel?: MachineTrustLevel;
}

/**
 * Dispatch reports, as the hub has checked them: `machineId` is the sending
 * socket's own machine (never the frame's), and `generation` is the claim the
 * report is for. The callee must still check the task is pinned to that
 * machine and still on that generation.
 */
export interface HubDispatchCallbacks {
  /** Called when a satellite reports completion of a federated dispatch task. */
  onDispatchComplete(input: {
    taskId: string;
    machineId: string;
    generation: number;
    status: "done" | "failed" | "blocked";
    resultDigest?: string;
    error?: string;
    workerSessionId?: string;
  }): void;
  /** Called when a satellite acknowledges a dispatch assignment. */
  onDispatchAck(input: {
    taskId: string;
    machineId: string;
    generation: number;
    accepted: boolean;
    workerSessionId?: string;
    error?: string;
  }): void;
  /** Called when a satellite reconnects and reports what survived (§8.1). */
  onReconcileReturn(machineId: string, activeWorkerIds: string[], activeTaskIds: string[]): void;
  /** Called on every heartbeat: renew the leases of the tasks it still runs. */
  onHeartbeat?(machineId: string, activeTaskIds: string[]): void;
}

/** At most this many machine ids may be registered to one identity. */
export const MAX_MACHINES_PER_IDENTITY = 32;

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
  accountId: string;
  projectId: string;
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
  #onMachineChange?: (machine: MachineWire, tenant: FederationTenant | null) => void;
  #dispatchCallbacks?: HubDispatchCallbacks;
  #nowFn: () => number;
  #scrub: (text: string) => string;

  constructor(
    store: Store,
    config: FederationHubConfig,
    opts?: {
      cards?: SessionCardStore;
      onMachineChange?: (machine: MachineWire, tenant: FederationTenant | null) => void;
      dispatchCallbacks?: HubDispatchCallbacks;
      nowFn?: () => number;
      /** Secret scrub for text a satellite sends that the hub shows or keeps (default: the store's). */
      scrub?: (text: string) => string;
    },
  ) {
    this.#store = store;
    this.#cards = opts?.cards;
    this.#config = config;
    this.#hlc = new HlcClock(config.machineId, opts?.nowFn);
    this.#onMachineChange = opts?.onMachineChange;
    this.#dispatchCallbacks = opts?.dispatchCallbacks;
    this.#nowFn = opts?.nowFn ?? (() => Date.now());
    this.#scrub = opts?.scrub ?? ((t) => this.#store.scrubText?.(t) ?? t);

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

  /** `tenant` is the machine's tenant (null for the hub's own row, which every tenant sees). */
  setOnMachineChange(cb: (machine: MachineWire, tenant: FederationTenant | null) => void): void {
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
        this.#emitMachine(id);
      }
    }
  }

  /** Handle an incoming raw WebSocket frame from an authenticated satellite. */
  handleMessage(socket: SatelliteSocket, raw: string, auth: FederationLinkAuth): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = satelliteInboundSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    const msg: SatelliteInboundMsg = parsed.data;

    if (msg.type === "federation.hello") {
      this.#hello(socket, msg, auth);
      return;
    }

    // Every other frame speaks for the machine this socket said hello as, and
    // only for it: a frame naming another machine (or sent before hello) is dropped.
    const sender = this.#socketToMachine.get(socket);
    const sat = sender ? this.#satellites.get(sender) : undefined;
    if (!sender || !sat || sat.socket !== socket || msg.machineId !== sender) return;
    this.#hlc.receive(msg.hlc);

    switch (msg.type) {
      case "federation.heartbeat": {
        const now = this.#nowFn();
        const prevStatus = sat.status;
        sat.lastSeenAt = now;
        sat.status = "live";
        this.#store.touchMachine(sender, now);
        if (msg.activeTaskIds?.length) this.#dispatchCallbacks?.onHeartbeat?.(sender, msg.activeTaskIds);
        if (prevStatus !== "live") this.#emitMachine(sender);
        break;
      }

      case "federation.state": {
        const now = this.#nowFn();
        sat.lastSeenAt = now;
        sat.status = "live";
        this.#store.touchMachine(sender, now);

        const sessionMap = new Map<string, FederatedSessionRecord>();
        for (const s of msg.sessions) {
          sessionMap.set(s.id, {
            ...s,
            machineId: sender,
            machineLabel: sat.label,
            accountId: sat.accountId,
            projectId: sat.projectId,
          });
        }
        this.#remoteSessions.set(sender, sessionMap);
        this.#emitMachine(sender);
        break;
      }

      case "federation.cards.sync": {
        if (!this.#cards) return;
        let maxUpdatedAt = 0;
        let maxHlc: string | null = null;
        const ceiling = this.#nowFn() + 60_000;
        for (const card of msg.cards) {
          // A card from the future would raise the watermark past real updates.
          const updatedAt = Math.min(card.updatedAt, ceiling);
          const applied = this.#cards.upsertMirroredCard({
            ...card,
            task: card.task === undefined ? undefined : this.#scrub(card.task),
            state: card.state === undefined ? undefined : this.#scrub(card.state),
            lastAction: card.lastAction === undefined ? undefined : this.#scrub(card.lastAction),
            openThreads: card.openThreads.map((t) => this.#scrub(t)),
            updatedAt,
            machineId: sender,
          });
          if (applied && updatedAt > maxUpdatedAt) {
            maxUpdatedAt = updatedAt;
            maxHlc = card.hlc ?? null;
          }
        }
        for (const fact of msg.facts) {
          this.#cards.upsertMirroredFact({
            ...fact,
            object: this.#scrub(fact.object),
            machineId: sender,
          });
        }
        if (maxUpdatedAt > 0) {
          this.#cards.setMachineWatermark(sender, maxUpdatedAt, maxHlc);
        }
        break;
      }

      case "federation.recall.result": {
        const pending = this.#pendingRecalls.get(msg.requestId);
        // Only the machine it was asked of may answer a request.
        if (!pending || pending.machineId !== sender) return;
        clearTimeout(pending.timer);
        this.#pendingRecalls.delete(msg.requestId);
        pending.resolve(
          msg.hits.map((h) => ({ ...h, summary: this.#scrub(h.summary), machineId: sender, machineLabel: sat.label })),
        );
        break;
      }

      case "federation.dispatch.ack": {
        this.#dispatchCallbacks?.onDispatchAck({
          taskId: msg.taskId,
          machineId: sender,
          generation: msg.generation,
          accepted: msg.accepted,
          ...(msg.workerSessionId ? { workerSessionId: msg.workerSessionId } : {}),
          ...(msg.error ? { error: this.#scrub(msg.error) } : {}),
        });
        break;
      }

      case "federation.dispatch.complete": {
        this.#store.audit(sat.identitySub, "federation.dispatch_complete", msg.workerSessionId, `task=${msg.taskId} machine=${sender} status=${msg.status}`);
        this.#dispatchCallbacks?.onDispatchComplete({
          taskId: msg.taskId,
          machineId: sender,
          generation: msg.generation,
          status: msg.status,
          ...(msg.resultDigest ? { resultDigest: this.#scrub(msg.resultDigest) } : {}),
          ...(msg.error ? { error: this.#scrub(msg.error) } : {}),
          ...(msg.workerSessionId ? { workerSessionId: msg.workerSessionId } : {}),
        });
        break;
      }

      case "federation.dispatch.reconcile": {
        this.#store.audit(sat.identitySub, "federation.reconcile", undefined, `machine=${sender} workers=${msg.activeWorkerIds.length} tasks=${msg.activeTaskIds?.length ?? 0}`);
        this.#dispatchCallbacks?.onReconcileReturn(sender, msg.activeWorkerIds, msg.activeTaskIds ?? []);
        break;
      }

      case "federation.machine_map.result": {
        const pending = this.#pendingMachineMaps.get(msg.requestId);
        if (!pending || pending.machineId !== sender) return;
        clearTimeout(pending.timer);
        this.#pendingMachineMaps.delete(msg.requestId);
        pending.resolve(msg.workspaces, msg.activeSessions, msg.runningSessions);
        break;
      }
    }
  }

  /**
   * A satellite's hello. Its machine id is a claim checked against what the
   * hub has on record: never the hub's own, never a row another identity or
   * tenant registered, one per socket. Refused links are closed 4003.
   */
  #hello(
    socket: SatelliteSocket,
    msg: Extract<SatelliteInboundMsg, { type: "federation.hello" }>,
    auth: FederationLinkAuth,
  ): void {
    const why = this.#helloRefusal(socket, msg.machineId, auth);
    if (why) {
      this.#store.audit(auth.sub, "federation.refused", undefined, `machine=${msg.machineId} reason=${why}`);
      try {
        socket.close(4003, why);
      } catch {
        // ignore
      }
      return;
    }

    this.#hlc.receive(msg.hlc);
    const now = this.#nowFn();
    const trustLevel: MachineTrustLevel = auth.trustLevel ?? "L1";
    // Replace a prior socket for this machine id (the same identity's: checked above).
    const existing = this.#satellites.get(msg.machineId);
    if (existing && existing.socket !== socket) {
      this.#socketToMachine.delete(existing.socket);
      try {
        existing.socket.close(1000, "Superseded by new connection");
      } catch {
        // ignore
      }
    }
    this.#satellites.set(msg.machineId, {
      machineId: msg.machineId,
      label: msg.label,
      identitySub: auth.sub,
      accountId: auth.accountId,
      projectId: auth.projectId,
      trustLevel,
      socket,
      lastSeenAt: now,
      capabilities: msg.capabilities,
      status: "live",
    });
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
      accountId: auth.accountId,
      projectId: auth.projectId,
    });
    this.#store.audit(auth.sub, "federation.connect", undefined, `machine=${msg.machineId} boot=${msg.bootId}${existing ? " superseded" : ""}`);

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
    this.#emitMachine(msg.machineId);
  }

  /** Why a hello may not register this machine id on this socket, or null. */
  #helloRefusal(socket: SatelliteSocket, machineId: string, auth: FederationLinkAuth): string | null {
    const already = this.#socketToMachine.get(socket);
    if (already !== undefined) return already === machineId ? "duplicate hello" : "one machine per connection";
    if (machineId === this.#config.machineId) return "machine id is the hub's own";
    const row = this.#store.getMachine(machineId);
    if (!row) {
      const owned = this.#store.listMachines().filter((m) => m.identitySub === auth.sub).length;
      return owned >= MAX_MACHINES_PER_IDENTITY ? "too many machines for this identity" : null;
    }
    if (row.role === "hub") return "machine id is a hub's";
    if (row.identitySub && row.identitySub !== auth.sub) return "machine id is registered to another identity";
    if ((row.accountId && row.accountId !== auth.accountId) || (row.projectId && row.projectId !== auth.projectId)) {
      return "machine id is registered to another tenant";
    }
    return null;
  }

  #emitMachine(machineId: string): void {
    if (!this.#onMachineChange) return;
    const wire = this.getMachineWire(machineId);
    if (!wire) return;
    const sat = this.#satellites.get(machineId);
    const row = sat ? null : this.#store.getMachine(machineId);
    const tenant =
      sat
        ? { accountId: sat.accountId, projectId: sat.projectId }
        : row?.accountId != null && row.projectId != null
          ? { accountId: row.accountId, projectId: row.projectId }
          : null;
    // A satellite row with no tenant on record is no tenant's: never broadcast to all.
    if (!tenant && wire.role !== "hub") return;
    this.#onMachineChange(wire, tenant);
  }

  /** Handle a satellite WebSocket closing. */
  handleDisconnect(socket: SatelliteSocket): void {
    const machineId = this.#socketToMachine.get(socket);
    if (!machineId) return;
    this.#socketToMachine.delete(socket);
    const sat = this.#satellites.get(machineId);
    if (sat && sat.socket === socket) {
      // Its row and mirrored sessions stay (shown stale/offline, §14.3); the
      // tenant is kept for the broadcast below.
      this.#satellites.delete(machineId);
      this.#store.audit(sat.identitySub, "federation.disconnect", undefined, `machine=${machineId}`);
      const wire = this.getMachineWire(machineId);
      if (wire) this.#onMachineChange?.(wire, { accountId: sat.accountId, projectId: sat.projectId });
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
        this.#store.audit(identitySub, "federation.revoked", undefined, `machine=${machineId}`);
        const wire = this.getMachineWire(machineId);
        if (wire) this.#onMachineChange?.(wire, { accountId: sat.accountId, projectId: sat.projectId });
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

  /**
   * The roster one tenant sees: the hub's own row, and the satellites
   * registered under that tenant. `identitySub` is the satellite's own
   * tenant's to see only (it is: the list is that tenant's).
   */
  listMachineWires(tenant: FederationTenant, localSessionCount = 0): MachineWire[] {
    return this.#store
      .listMachines()
      .filter((r) => r.role === "hub" || r.id === this.#config.machineId || sameTenant(r, tenant))
      .map((r) => this.getMachineWire(r.id, localSessionCount))
      .filter((m): m is MachineWire => m !== null);
  }

  /** One tenant's sessions mirrored from satellites (including stale/offline ones, §14.3). */
  listRemoteSessions(tenant: FederationTenant, machineFilter?: string): FederatedSessionRecord[] {
    const out: FederatedSessionRecord[] = [];
    for (const [mId, sessions] of this.#remoteSessions) {
      if (machineFilter && mId !== machineFilter) continue;
      for (const s of sessions.values()) {
        if (sameTenant(s, tenant)) out.push(s);
      }
    }
    return out;
  }

  /** Find which machine owns a remote session id, within one tenant. */
  findRemoteSession(sessionId: string, tenant: FederationTenant): FederatedSessionRecord | null {
    for (const sessions of this.#remoteSessions.values()) {
      const hit = sessions.get(sessionId);
      if (hit && sameTenant(hit, tenant)) return hit;
    }
    return null;
  }

  /** Whether a machine id is one this tenant may target (the hub, or its own satellite). */
  isKnownMachine(machineId: string, tenant: FederationTenant): boolean {
    if (machineId === this.#config.machineId) return true;
    const row = this.#store.getMachine(machineId);
    return Boolean(row && row.role === "satellite" && sameTenant(row, tenant));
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
      generation: number;
      createdBy: string;
      tenant: FederationTenant;
    },
  ): boolean {
    const sat = this.#satellites.get(machineId);
    if (!sat || sat.status === "offline") return false;
    // A task is only ever handed to a satellite of its own tenant.
    if (!sameTenant(sat, task.tenant)) return false;
    const { tenant: _tenant, ...wire } = task;
    this.#send(sat.socket, {
      type: "federation.dispatch.assign",
      ...wire,
      requireSandbox: true,
      hlc: this.#hlc.now(),
    });
    return true;
  }

  /** Forward an interrupt to the satellite owning a remote session of this tenant. */
  interruptRemoteSession(sessionId: string, tenant: FederationTenant): boolean {
    const session = this.findRemoteSession(sessionId, tenant);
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
    tenant: FederationTenant;
    query: string;
    limit: number;
    workspaceId?: string;
    gitAlias?: string;
    workstream?: string;
    machineId?: string;
    timeoutMs?: number;
  }): Promise<ScatterRecallResult> {
    const timeoutMs = opts.timeoutMs ?? this.#config.recallTimeoutMs;
    const machines = this.listMachineWires(opts.tenant);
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
        ...(opts.workstream ? { workstream: opts.workstream } : {}),
      });
      promises.push(p);
    }

    const perMachine = await Promise.all(promises);
    return { hits: interleave(perMachine), unavailableMachines };
  }

  /** Scatter machine_map across one tenant's machines (F4). */
  async scatterMachineMap(tenant: FederationTenant, timeoutMs = 1500): Promise<MachineMapReport[]> {
    const machines = this.listMachineWires(tenant);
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

function sameTenant(a: { accountId?: string | null; projectId?: string | null }, b: FederationTenant): boolean {
  return a.accountId != null && a.projectId != null && a.accountId === b.accountId && a.projectId === b.projectId;
}

/**
 * Each machine's hits in its own rank order, merged round-robin: a fused rank
 * over the flat list would rank every machine's best hit below the first
 * machine's worst.
 */
function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    for (const l of lists) if (i < l.length) out.push(l[i]!);
  }
  return out;
}
