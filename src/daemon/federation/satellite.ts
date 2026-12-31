/**
 * FederationSatellite — runs on satellite daemons (`federation.role === "satellite"`).
 *
 * Dials outbound to the hub's `/federation` WebSocket endpoint, authenticates
 * with a ZeroID token carrying `fleet:replicate`, replicates local session state
 * + watermarked cards/facts, answers scatter-gather recall & machine_map
 * requests, and executes hub-assigned dispatch tasks locally.
 *
 * Note: Satellites NEVER run a conductor (§9, §15 Q7).
 */

import { HlcClock } from "../hlc.js";
import type { SessionCardStore } from "../memory/cards.js";
import type { MachineCapabilitiesWire } from "../../protocol/types.js";
import type {
  FleetSessionView,
  HubOutboundMsg,
  MachineMapWorkspace,
  RemoteRecallHit,
  SatelliteInboundMsg,
} from "./types.js";

export interface SatelliteTransport {
  send(data: string): void;
  close(): void;
}

export interface SatelliteCallbacks {
  listLocalSessions(): FleetSessionView[];
  getActiveWorkerIds(): string[];
  recallLocal(opts: {
    query: string;
    limit: number;
    workspaceId?: string;
    gitAlias?: string;
  }): Promise<RemoteRecallHit[]>;
  executeDispatch(input: {
    taskId: string;
    kind: "send" | "spawn";
    shape: "ship" | "scout";
    targetSession?: string;
    workdir?: string;
    prompt: string;
    provider?: string;
    model?: string;
    workstream?: string;
  }): Promise<{
    status: "done" | "failed" | "blocked";
    workerSessionId?: string;
    resultDigest?: string;
    error?: string;
  }>;
  interruptSession(sessionId: string): Promise<void>;
  buildMachineMap(): Promise<{
    workspaces: MachineMapWorkspace[];
    activeSessions: number;
    runningSessions: number;
  }>;
}

export interface FederationSatelliteConfig {
  machineId: string;
  machineLabel: string;
  bootId: string;
  upstreamUrl: string;
  heartbeatIntervalMs: number;
  capabilities?: MachineCapabilitiesWire;
  /** Returns a fresh ZeroID token with `fleet:replicate` scope. */
  getToken: () => Promise<string> | string;
}

export class FederationSatellite {
  #config: FederationSatelliteConfig;
  #callbacks: SatelliteCallbacks;
  #cards?: SessionCardStore;
  #hlc: HlcClock;
  #ws: WebSocket | SatelliteTransport | null = null;
  #connected = false;
  #stopped = false;
  #heartbeatTimer?: ReturnType<typeof setInterval>;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #reconnectAttempt = 0;

  constructor(
    config: FederationSatelliteConfig,
    callbacks: SatelliteCallbacks,
    cards?: SessionCardStore,
  ) {
    this.#config = config;
    this.#callbacks = callbacks;
    this.#cards = cards;
    this.#hlc = new HlcClock(config.machineId);
  }

  get isConnected(): boolean {
    return this.#connected;
  }

  get machineId(): string {
    return this.#config.machineId;
  }

  start(): void {
    this.#stopped = false;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#connected = false;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    if (this.#ws) {
      try {
        this.#ws.close();
      } catch {
        // ignore
      }
      this.#ws = null;
    }
  }

  /** Push updated local session state upstream immediately. */
  pushState(): void {
    if (!this.#connected || !this.#ws) return;
    this.#send({
      type: "federation.state",
      machineId: this.#config.machineId,
      hlc: this.#hlc.now(),
      sessions: this.#callbacks.listLocalSessions(),
    });
  }

  /** Push newly updated cards/facts upstream. */
  pushCardsSince(sinceUpdatedAt: number): void {
    if (!this.#connected || !this.#ws || !this.#cards) return;
    const cards = this.#cards.listCardsSince(sinceUpdatedAt, 200);
    const facts = this.#cards.listFactsSince(sinceUpdatedAt, 500);
    if (cards.length === 0 && facts.length === 0) return;
    this.#send({
      type: "federation.cards.sync",
      machineId: this.#config.machineId,
      hlc: this.#hlc.now(),
      cards: cards.map((c) => ({
        sessionId: c.sessionId,
        workspaceId: c.workspaceId,
        ...(c.repo ? { repo: c.repo } : {}),
        ...(c.branch ? { branch: c.branch } : {}),
        ...(c.task ? { task: c.task } : {}),
        ...(c.state ? { state: c.state } : {}),
        ...(c.lastAction ? { lastAction: c.lastAction } : {}),
        openThreads: c.openThreads,
        entities: c.entities,
        ...(c.gitAlias ? { gitAlias: c.gitAlias } : {}),
        ...(c.hlc ? { hlc: c.hlc } : {}),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
      facts: facts.map((f) => ({
        id: f.id,
        sessionId: f.sessionId,
        subject: f.subject,
        predicate: f.predicate,
        object: f.object,
        validAt: f.validAt,
        invalidAt: f.invalidAt,
        createdAt: f.createdAt,
        expiredAt: f.expiredAt,
        ...(f.hlc ? { hlc: f.hlc } : {}),
      })),
    });
  }

  /**
   * Attach an already-open transport (useful for deterministic unit/integration
   * tests without opening TCP sockets).
   */
  attachTransport(transport: SatelliteTransport): { onMessage: (raw: string) => void; onClose: () => void } {
    this.#ws = transport;
    this.#connected = true;
    this.#reconnectAttempt = 0;
    this.#onOpen();
    return {
      onMessage: (raw: string) => {
        void this.#handleHubMessage(raw);
      },
      onClose: () => {
        this.#onClose();
      },
    };
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    try {
      const token = await this.#config.getToken();
      const url = new URL("/federation", this.#config.upstreamUrl);
      if (url.protocol === "https:") url.protocol = "wss:";
      else if (url.protocol === "http:") url.protocol = "ws:";

      const ws = new WebSocket(url.toString(), {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      } as unknown as string[]);
      this.#ws = ws;

      ws.addEventListener("open", () => {
        this.#connected = true;
        this.#reconnectAttempt = 0;
        this.#onOpen();
      });

      ws.addEventListener("message", (ev) => {
        const data = typeof ev.data === "string" ? ev.data : String(ev.data);
        void this.#handleHubMessage(data);
      });

      ws.addEventListener("close", () => {
        this.#onClose();
      });

      ws.addEventListener("error", () => {
        // close event will trigger reconnect
      });
    } catch {
      this.#scheduleReconnect();
    }
  }

  #onOpen(): void {
    this.#send({
      type: "federation.hello",
      machineId: this.#config.machineId,
      label: this.#config.machineLabel,
      bootId: this.#config.bootId,
      hlc: this.#hlc.now(),
      role: "satellite",
      ...(this.#config.capabilities ? { capabilities: this.#config.capabilities } : {}),
    });

    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = setInterval(() => {
      if (!this.#connected) return;
      this.#send({
        type: "federation.heartbeat",
        machineId: this.#config.machineId,
        hlc: this.#hlc.now(),
        activeWorkerIds: this.#callbacks.getActiveWorkerIds(),
      });
    }, this.#config.heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();
  }

  #onClose(): void {
    this.#connected = false;
    this.#ws = null;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer) return;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(this.#reconnectAttempt, 5));
    const jitter = Math.floor(Math.random() * 500);
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connect();
    }, base + jitter);
    this.#reconnectTimer.unref?.();
  }

  async #handleHubMessage(raw: string): Promise<void> {
    let msg: HubOutboundMsg;
    try {
      msg = JSON.parse(raw) as HubOutboundMsg;
    } catch {
      return;
    }
    if (msg.hlc) this.#hlc.receive(msg.hlc);

    switch (msg.type) {
      case "federation.hello.ack": {
        // 1. Reconcile any surviving workers (§8.1)
        this.#send({
          type: "federation.dispatch.reconcile",
          machineId: this.#config.machineId,
          activeWorkerIds: this.#callbacks.getActiveWorkerIds(),
          hlc: this.#hlc.now(),
        });
        // 2. Push current session state
        this.pushState();
        // 3. Watermarked card/fact resync (§15 Q2)
        this.pushCardsSince(msg.cardWatermark.lastUpdatedAt);
        break;
      }

      case "federation.recall.request": {
        try {
          const hits = await this.#callbacks.recallLocal({
            query: msg.query,
            limit: msg.limit,
            workspaceId: msg.workspaceId,
            gitAlias: msg.gitAlias,
          });
          this.#send({
            type: "federation.recall.result",
            requestId: msg.requestId,
            machineId: this.#config.machineId,
            hlc: this.#hlc.now(),
            hits: hits.map((h) => ({ ...h, machineId: this.#config.machineId })),
          });
        } catch (err) {
          this.#send({
            type: "federation.recall.result",
            requestId: msg.requestId,
            machineId: this.#config.machineId,
            hlc: this.#hlc.now(),
            hits: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "federation.dispatch.assign": {
        this.#send({
          type: "federation.dispatch.ack",
          taskId: msg.taskId,
          machineId: this.#config.machineId,
          accepted: true,
          hlc: this.#hlc.now(),
        });
        try {
          const result = await this.#callbacks.executeDispatch({
            taskId: msg.taskId,
            kind: msg.kind,
            shape: msg.shape,
            targetSession: msg.targetSession,
            workdir: msg.workdir,
            prompt: msg.prompt,
            provider: msg.provider,
            model: msg.model,
            workstream: msg.workstream,
          });
          this.#send({
            type: "federation.dispatch.complete",
            taskId: msg.taskId,
            machineId: this.#config.machineId,
            status: result.status,
            ...(result.resultDigest ? { resultDigest: result.resultDigest } : {}),
            ...(result.error ? { error: result.error } : {}),
            ...(result.workerSessionId ? { workerSessionId: result.workerSessionId } : {}),
            hlc: this.#hlc.now(),
          });
        } catch (err) {
          this.#send({
            type: "federation.dispatch.complete",
            taskId: msg.taskId,
            machineId: this.#config.machineId,
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
            hlc: this.#hlc.now(),
          });
        }
        break;
      }

      case "federation.interrupt": {
        await this.#callbacks.interruptSession(msg.sessionId);
        break;
      }

      case "federation.machine_map.request": {
        const map = await this.#callbacks.buildMachineMap();
        this.#send({
          type: "federation.machine_map.result",
          requestId: msg.requestId,
          machineId: this.#config.machineId,
          hlc: this.#hlc.now(),
          ...map,
        });
        break;
      }
    }
  }

  #send(msg: SatelliteInboundMsg): void {
    if (!this.#ws) return;
    try {
      this.#ws.send(JSON.stringify(msg));
    } catch {
      // ignore send failures; close handler will reconnect
    }
  }
}
