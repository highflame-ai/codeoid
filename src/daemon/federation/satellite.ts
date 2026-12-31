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

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HlcClock } from "../hlc.js";
import type { SessionCardStore } from "../memory/cards.js";
import type { MachineCapabilitiesWire } from "../../protocol/types.js";
import {
  FEDERATION_LIMITS,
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
  executeDispatch(input: DispatchInput, hooks: { onStarted(workerSessionId: string): void }): Promise<DispatchResult>;
  /** The hub acknowledged a task's final report: nothing more is owed for it. */
  onReportAcked?(taskId: string, generation: number): void;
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
  /**
   * `federation.allowInsecureUpstream`: also dial plain `ws://` to a hub on a
   * private network (a VPN or tailnet address or name). Never to a public one.
   */
  allowInsecure?: boolean;
  /** Called with each state the link enters, for the daemon's log. */
  onLink?: (state: "connected" | "disconnected" | "refused", detail?: string) => void;
}

/** What a finished assignment reports. */
export interface DispatchResult {
  status: "done" | "failed" | "blocked";
  workerSessionId?: string;
  resultDigest?: string;
  error?: string;
}

/** Assignments a satellite holds at once (running, or finished with the report unacknowledged): past it, refused. */
export const MAX_HELD_ASSIGNMENTS = 200;

/** How long before its token's expiry a link asks for it to be renewed. */
const REAUTH_LEAD_MS = 60_000;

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
  #reauthTimer?: ReturnType<typeof setTimeout>;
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
    federationUrl(config.upstreamUrl, config.allowInsecure);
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
    if (this.#reauthTimer) {
      clearTimeout(this.#reauthTimer);
      this.#reauthTimer = undefined;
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

  /**
   * Work that outlived a daemon restart, handed back before `start()`: an
   * assignment still running here (its report follows `done`), or one that
   * finished with its report not yet acknowledged. Both are named in the next
   * reconcile, so the hub neither re-runs the first nor forgets the second.
   */
  adoptRunning(ref: { taskId: string; generation: number; workerSessionId?: string }, done: Promise<DispatchResult>): void {
    if (this.#running.has(ref.taskId) || this.#outbox.has(ref.taskId)) return;
    this.#running.set(ref.taskId, { generation: ref.generation, ...(ref.workerSessionId ? { workerSessionId: ref.workerSessionId } : {}) });
    void this.#finish(ref.taskId, ref.generation, done);
  }

  adoptReport(ref: { taskId: string; generation: number }, result: DispatchResult): void {
    if (this.#running.has(ref.taskId) || this.#outbox.has(ref.taskId)) return;
    this.#outbox.set(ref.taskId, this.#reportOf(ref.taskId, ref.generation, result));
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
      const url = await dialUrl(federationUrl(this.#config.upstreamUrl, this.#config.allowInsecure));
      const token = await this.#config.getToken();
      // A stop while the token was fetched opens nothing.
      if (this.#stopped) return;
      this.#scheduleReauth(token);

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

      ws.addEventListener("close", (ev) => {
        // Not this link's close: a stale socket's must not drop its successor.
        if (this.#ws !== ws) return;
        const refused = ev.code === 4003 || ev.code === 1002;
        this.#config.onLink?.(refused ? "refused" : "disconnected", ev.reason || (this.#connected ? undefined : "the hub did not accept the connection"));
        this.#onClose();
      });

      ws.addEventListener("error", () => {
        // close event will trigger reconnect
      });
    } catch (err) {
      this.#config.onLink?.("disconnected", err instanceof Error ? err.message : String(err));
      this.#scheduleReconnect();
    }
  }

  /**
   * Renew the link's token a minute before it expires (`federation.reauth`),
   * so a long-lived link isn't closed and re-made at every expiry. A renewal
   * the hub refuses changes nothing: the link closes at expiry and is re-dialled.
   */
  #scheduleReauth(token: string): void {
    if (this.#reauthTimer) clearTimeout(this.#reauthTimer);
    this.#reauthTimer = undefined;
    const exp = jwtExpMs(token);
    if (exp === undefined) return;
    const wait = Math.max(5_000, exp - Date.now() - REAUTH_LEAD_MS);
    // Past a timer's range the link will have been re-made long before.
    if (wait > 2 ** 31 - 1) return;
    this.#reauthTimer = setTimeout(() => {
      this.#reauthTimer = undefined;
      void this.#reauth();
    }, wait);
    this.#reauthTimer.unref?.();
  }

  async #reauth(): Promise<void> {
    if (this.#stopped) return;
    try {
      const token = await this.#config.getToken();
      if (this.#stopped) return;
      if (this.#connected) {
        this.#send({ type: "federation.reauth", machineId: this.#config.machineId, hlc: this.#hlc.now(), token });
      }
      this.#scheduleReauth(token);
    } catch {
      // The link closes at expiry and the reconnect fetches a token again.
    }
  }

  #onOpen(): void {
    this.#config.onLink?.("connected");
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
        if (held && held.generation === msg.generation) {
          this.#outbox.delete(msg.taskId);
          this.#callbacks.onReportAcked?.(msg.taskId, msg.generation);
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
    // Bounded: one link can't fill this daemon's queue (each prompt may be large).
    if (this.#running.size + this.#outbox.size >= MAX_HELD_ASSIGNMENTS) {
      ack(false, { error: "this machine holds too many assignments already" });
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
    await this.#finish(
      msg.taskId,
      msg.generation,
      // Started inside the chain: a throw before its first await is a failed run too.
      Promise.resolve().then(() =>
        this.#callbacks.executeDispatch(input, {
          onStarted: (workerSessionId) => {
            entry.workerSessionId = workerSessionId;
            ack(true, { workerSessionId });
          },
        }),
      ),
    );
  }

  /** Wait for a running assignment, then hold its report until the hub acknowledges it. */
  async #finish(taskId: string, generation: number, done: Promise<DispatchResult>): Promise<void> {
    let result: DispatchResult;
    try {
      result = await done;
    } catch (err) {
      result = { status: "failed", error: err instanceof Error ? err.message : String(err) };
    }
    const report = this.#reportOf(taskId, generation, result);
    // Held until the hub acknowledges it, then sent (now, or after the next reconcile).
    this.#outbox.set(taskId, report);
    this.#running.delete(taskId);
    if (this.#connected) this.#send(report);
  }

  #reportOf(taskId: string, generation: number, result: DispatchResult): Extract<SatelliteInboundMsg, { type: "federation.dispatch.complete" }> {
    return {
      type: "federation.dispatch.complete",
      taskId,
      machineId: this.#config.machineId,
      generation,
      status: result.status,
      ...(result.resultDigest ? { resultDigest: result.resultDigest.slice(0, FEDERATION_LIMITS.TEXT) } : {}),
      ...(result.error ? { error: result.error.slice(0, FEDERATION_LIMITS.TEXT) } : {}),
      ...(result.workerSessionId ? { workerSessionId: result.workerSessionId } : {}),
      hlc: this.#hlc.now(),
    };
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

/** A token's `exp` in epoch ms, read without verifying it (it is this daemon's own, fresh from the issuer). */
export function jwtExpMs(token: string): number | undefined {
  try {
    const seg = token.split(".")[1];
    if (!seg) return undefined;
    const claims = JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" && claims.exp > 0 ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a host is on a private network: a loopback, RFC 1918, CGNAT
 * (100.64/10: a tailnet's), link-local or unique-local address, or a name
 * that can only resolve inside one (`.ts.net`, `.local`, `.lan`, `.internal`,
 * `.home.arpa`, or a bare single-label name). Any other name or address is public.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK.has(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(":")) {
    // fc00::/7 (unique local, a tailnet's fd7a:…) and fe80::/10 (link-local).
    return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) return false;
  // All digits and dots that didn't parse above is no name.
  if (/^[0-9.]+$/.test(h)) return false;
  if (!h.includes(".")) return true;
  return [".ts.net", ".local", ".lan", ".internal", ".home.arpa"].some((suffix) => h.endsWith(suffix));
}

/**
 * The hub's `/federation` URL. The link carries a bearer token and dispatch
 * prompts, so it must be TLS (`https:`/`wss:`); plain `http:`/`ws:` is
 * allowed to a loopback hub, and with `allowInsecure`
 * (`federation.allowInsecureUpstream`) to a hub on a private network, where
 * the VPN or tailnet is what encrypts it.
 */
export function federationUrl(upstream: string, allowInsecure = false): URL {
  const url = new URL("/federation", upstream);
  if (url.username || url.password) throw new Error("federation.upstream must not carry a username or password");
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "wss:") return url;
  if (url.protocol === "ws:" && (LOOPBACK.has(url.hostname) || (allowInsecure && isPrivateHost(url.hostname)))) return url;
  throw new Error(
    url.protocol === "ws:" && isPrivateHost(url.hostname)
      ? `federation.upstream is plain ${url.protocol}//${url.host}: use https:// or wss://, or set federation.allowInsecureUpstream for a hub reached over a VPN or tailnet`
      : `federation.upstream must be https:// or wss:// (plain only to a loopback hub, or with federation.allowInsecureUpstream to a private-network one): ${url.protocol}//${url.host}`,
  );
}

/**
 * The URL a link is dialled at. A plain `ws://` hub named by host name is
 * resolved here and dialled by address: the name's spelling says nothing of
 * where it leads, and the link's token must not go in cleartext to a public
 * address a resolver handed back. Every address must be private.
 */
export async function dialUrl(url: URL, resolve: (host: string) => Promise<string[]> = lookupAll): Promise<URL> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "ws:" || isIP(host) !== 0 || host === "localhost") return url;
  const addresses = await resolve(host);
  if (addresses.length === 0) throw new Error(`federation.upstream: ${host} did not resolve`);
  const pub = addresses.find((a) => !isPrivateHost(a));
  if (pub) throw new Error(`federation.upstream: ${host} resolves to ${pub}, which is not on a private network: use https://`);
  const dialled = new URL(url.toString());
  dialled.hostname = isIP(addresses[0]!) === 6 ? `[${addresses[0]}]` : addresses[0]!;
  return dialled;
}

async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}
