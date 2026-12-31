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
import {
  hubOutboundSchema,
  type DispatchAssignMsg,
  type FleetSessionView,
  type HubOutboundMsg,
  type MachineMapWorkspace,
  type RemoteRecallHit,
  type SatelliteInboundMsg,
} from "./types.js";

/** What a satellite runs for the hub: the assignment as the hub sent it, checked. */
export type DispatchInput = Omit<DispatchAssignMsg, "type" | "hlc">;

export interface SatelliteTransport {
  send(data: string): void;
  close(): void;
}

/**
 * What the satellite asks of its daemon. Every callback answers for ONE
 * tenant: the link token's (its accountId/projectId). A session, card,
 * workspace or worker of any other tenant on this machine must never be
 * listed, interrupted or recalled through the link, and a closed workstream's
 * text never leaves it.
 */
export interface SatelliteCallbacks {
  listLocalSessions(): FleetSessionView[];
  getActiveWorkerIds(): string[];
  /** Whether a card or fact may go to the hub (the link's tenant, no closed workstream). Default: none may. */
  replicable?(ref: { sessionId: string }): boolean;
  /**
   * Local recall for the hub. Must apply this daemon's own tenancy and
   * closed-workstream withholding, and `workstream` when given.
   */
  recallLocal(opts: {
    query: string;
    limit: number;
    workspaceId?: string;
    gitAlias?: string;
    workstream?: string;
  }): Promise<RemoteRecallHit[]>;
  /**
   * Decide, before acking, whether this daemon will run an assignment: under
   * its own workdir and workstream rules, and only inside an enforced sandbox
   * (`requireSandbox`). A refusal is acked `accepted: false` and nothing runs.
   */
  admitDispatch(input: DispatchInput): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Run an admitted assignment; `onStarted` once its worker session exists. */
  executeDispatch(input: DispatchInput, hooks: { onStarted(workerSessionId: string): void }): Promise<{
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
  /** Assignments running here, by task id (an assign repeated for one is not run twice). */
  #running = new Map<string, { generation: number; workerSessionId?: string }>();
  /**
   * Completion reports the hub hasn't acknowledged (`dispatch.complete.ack`):
   * re-sent after each reconcile, and listed in it as still held, so a report
   * lost on a closing link is neither forgotten nor its task judged lost.
   */
  #outbox = new Map<string, Extract<SatelliteInboundMsg, { type: "federation.dispatch.complete" }>>();

  constructor(
    config: FederationSatelliteConfig,
    callbacks: SatelliteCallbacks,
    cards?: SessionCardStore,
  ) {
    // Refused at construction, not retried forever: a cleartext upstream is a config error.
    federationUrl(config.upstreamUrl);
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
    const replicable = this.#callbacks.replicable ?? (() => false);
    // Paged by (updated_at, session_id): every card past the watermark goes, ties at a page edge included.
    let cursor: { updatedAt: number; sessionId: string } | undefined;
    for (let page = 0; page < 1000; page++) {
      const batch = this.#cards.listCardsSince(sinceUpdatedAt, 200, cursor);
      if (batch.length === 0) break;
      const last = batch[batch.length - 1]!;
      cursor = { updatedAt: last.updatedAt, sessionId: last.sessionId };
      this.#sendCards(batch.filter((c) => replicable({ sessionId: c.sessionId })), []);
      if (batch.length < 200) break;
    }
    const facts = this.#cards.listFactsSince(sinceUpdatedAt, 1000).filter((f) => replicable({ sessionId: f.sessionId }));
    if (facts.length > 0) this.#sendCards([], facts);
  }

  #sendCards(cards: ReturnType<SessionCardStore["listCardsSince"]>, facts: ReturnType<SessionCardStore["listFactsSince"]>): void {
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
      const url = federationUrl(this.#config.upstreamUrl);
      const token = await this.#config.getToken();
      // A stop while the token was fetched opens nothing.
      if (this.#stopped) return;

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
        activeTasks: this.#heldTasks(false),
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
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = hubOutboundSchema.safeParse(json);
    if (!parsed.success) return;
    const msg: HubOutboundMsg = parsed.data;
    this.#hlc.receive(msg.hlc);
    try {
      await this.#dispatchHubMessage(msg);
    } catch (err) {
      console.warn(`[codeoid] federation: ${msg.type} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #dispatchHubMessage(msg: HubOutboundMsg): Promise<void> {
    switch (msg.type) {
      case "federation.hello.ack": {
        // 1. Reconcile (§8.1): what still runs here, and what finished with its report pending.
        this.#send({
          type: "federation.dispatch.reconcile",
          machineId: this.#config.machineId,
          activeWorkerIds: this.#callbacks.getActiveWorkerIds(),
          activeTasks: this.#heldTasks(true),
          hlc: this.#hlc.now(),
        });
        // 1b. Reports the hub hasn't acknowledged: sent again (kept until it does).
        for (const report of this.#outbox.values()) this.#send(report);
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
            workstream: msg.workstream,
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
        await this.#runAssignment(msg);
        break;
      }

      case "federation.dispatch.complete.ack": {
        const held = this.#outbox.get(msg.taskId);
        if (held && held.generation === msg.generation) this.#outbox.delete(msg.taskId);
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

  async #runAssignment(msg: DispatchAssignMsg): Promise<void> {
    const { type: _type, hlc: _hlc, ...input } = msg;
    const ack = (accepted: boolean, extra: { workerSessionId?: string; error?: string } = {}) =>
      this.#send({
        type: "federation.dispatch.ack",
        taskId: msg.taskId,
        machineId: this.#config.machineId,
        generation: msg.generation,
        accepted,
        ...extra,
        hlc: this.#hlc.now(),
      });
    const prior = this.#running.get(msg.taskId);
    if (prior) {
      // A repeat (the hub re-sent it): never run twice; say again what runs.
      if (prior.generation === msg.generation) ack(true, prior.workerSessionId ? { workerSessionId: prior.workerSessionId } : {});
      return;
    }
    // Reserved before the first await: a repeat arriving meanwhile finds it.
    const entry: { generation: number; workerSessionId?: string } = { generation: msg.generation };
    this.#running.set(msg.taskId, entry);
    let admitted: { ok: true } | { ok: false; error: string };
    try {
      admitted = await this.#callbacks.admitDispatch(input);
    } catch (err) {
      admitted = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!admitted.ok) {
      this.#running.delete(msg.taskId);
      ack(false, { error: admitted.error });
      return;
    }
    ack(true);
    let report: Extract<SatelliteInboundMsg, { type: "federation.dispatch.complete" }>;
    try {
      const result = await this.#callbacks.executeDispatch(input, {
        onStarted: (workerSessionId) => {
          entry.workerSessionId = workerSessionId;
          ack(true, { workerSessionId });
        },
      });
      report = {
        type: "federation.dispatch.complete",
        taskId: msg.taskId,
        machineId: this.#config.machineId,
        generation: msg.generation,
        status: result.status,
        ...(result.resultDigest ? { resultDigest: result.resultDigest } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.workerSessionId ? { workerSessionId: result.workerSessionId } : {}),
        hlc: this.#hlc.now(),
      };
    } catch (err) {
      report = {
        type: "federation.dispatch.complete",
        taskId: msg.taskId,
        machineId: this.#config.machineId,
        generation: msg.generation,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        hlc: this.#hlc.now(),
      };
    }
    // Held until the hub acknowledges it, then sent (now, or after the next reconcile).
    this.#outbox.set(msg.taskId, report);
    this.#running.delete(msg.taskId);
    if (this.#connected) this.#send(report);
  }

  /** Tasks this satellite holds, with their generations; `withReports`: those whose report isn't acknowledged too. */
  #heldTasks(withReports: boolean): Array<{ taskId: string; generation: number }> {
    const held = new Map<string, number>();
    for (const [taskId, e] of this.#running) held.set(taskId, e.generation);
    if (withReports) for (const [taskId, r] of this.#outbox) held.set(taskId, r.generation);
    return [...held].map(([taskId, generation]) => ({ taskId, generation }));
  }

  /** Whether the frame was handed to the transport. */
  #send(msg: SatelliteInboundMsg): boolean {
    if (!this.#ws) return false;
    try {
      this.#ws.send(JSON.stringify(msg));
      return true;
    } catch {
      // close handler will reconnect
      return false;
    }
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * The hub's `/federation` URL. The link carries a bearer token and dispatch
 * prompts, so it must be TLS (`https:`/`wss:`); plain `http:`/`ws:` is
 * allowed only to a loopback hub.
 */
export function federationUrl(upstream: string): URL {
  const url = new URL("/federation", upstream);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOOPBACK.has(url.hostname))) {
    throw new Error(`federation.upstream must be https:// or wss:// (plain only to a loopback hub): ${url.protocol}//${url.host}`);
  }
  return url;
}
