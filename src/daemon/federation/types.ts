/**
 * Federation wire types & validation schemas for the hub ↔ satellite link
 * (`/federation`, docs/federation-design.md D2, §6, §7, §8).
 *
 * Notice: NO raw transcripts ever cross this link. Upstream carries session
 * metadata, status, usage, session cards, bi-temporal facts, and recall/dispatch
 * digests.
 */

import { z } from "zod";
import type { FleetSessionView } from "../fleet.js";
import type { SessionCard, Fact } from "../memory/cards.js";
import type { MachineCapabilitiesWire, MachineTrustLevel, MachineWire } from "../../protocol/types.js";

/**
 * Bounds on every inbound frame (one authenticated socket must not be able to
 * grow the hub's memory or database without limit).
 */
export const FEDERATION_LIMITS = {
  ID: 128,
  SHORT: 256,
  PATH: 4096,
  TEXT: 16_384,
  SESSIONS: 2000,
  CARDS: 500,
  FACTS: 1000,
  HITS: 200,
  WORKERS: 2000,
  WORKSPACES: 1000,
  LIST: 64,
} as const;

const L = FEDERATION_LIMITS;
const id = () => z.string().min(1).max(L.ID);
const short = () => z.string().max(L.SHORT);
const hlc = () => z.string().min(1).max(L.SHORT);
/** A dispatch task a satellite holds, with the claim generation it was assigned under. */
const taskRef = () => z.object({ taskId: id(), generation: z.number().int().nonnegative() });

export const federationCapabilitiesSchema = z.object({
  providers: z.array(short()).max(L.LIST).optional(),
  gpu: z.boolean().optional(),
  os: short().optional(),
  arch: short().optional(),
  tags: z.array(short()).max(L.LIST).optional(),
});

export const federationHelloSchema = z.object({
  type: z.literal("federation.hello"),
  machineId: id(),
  label: z.string().min(1).max(L.ID),
  bootId: id(),
  hlc: hlc(),
  role: z.literal("satellite"),
  capabilities: federationCapabilitiesSchema.optional(),
});

export const federationHeartbeatSchema = z.object({
  type: z.literal("federation.heartbeat"),
  machineId: id(),
  hlc: hlc(),
  activeWorkerIds: z.array(id()).max(L.WORKERS).optional(),
  /** Dispatch tasks the satellite is still running (lease renewal, §8). */
  activeTasks: z.array(taskRef()).max(L.WORKERS).optional(),
});

export const federationSessionViewSchema = z.object({
  id: id(),
  name: short(),
  workdir: z.string().max(L.PATH),
  workspaceId: short(),
  status: z.string().max(64),
  role: z.enum(["conductor", "worker"]).optional(),
  providerId: z.string().max(64),
  model: short().optional(),
  attachedClients: z.number().int().nonnegative(),
  createdAt: z.string().max(64),
  workstream: z.string().max(64).optional(),
});

export const federationStateSchema = z.object({
  type: z.literal("federation.state"),
  machineId: id(),
  hlc: hlc(),
  sessions: z.array(federationSessionViewSchema).max(L.SESSIONS),
});

export const replicatedCardSchema = z.object({
  sessionId: id(),
  workspaceId: short(),
  repo: short().optional(),
  branch: short().optional(),
  task: z.string().max(L.TEXT).optional(),
  state: z.string().max(L.TEXT).optional(),
  lastAction: z.string().max(L.TEXT).optional(),
  openThreads: z.array(z.string().max(L.TEXT)).max(L.LIST),
  entities: z.array(short()).max(L.LIST * 4),
  gitAlias: short().optional(),
  hlc: hlc().optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
});

export const replicatedFactSchema = z.object({
  id: id(),
  sessionId: id(),
  subject: short(),
  predicate: short(),
  object: z.string().max(L.TEXT),
  validAt: z.number().finite(),
  invalidAt: z.number().finite().nullable(),
  createdAt: z.number().finite(),
  expiredAt: z.number().finite().nullable(),
  hlc: hlc().optional(),
});

export const federationCardsSyncSchema = z.object({
  type: z.literal("federation.cards.sync"),
  machineId: id(),
  hlc: hlc(),
  cards: z.array(replicatedCardSchema).max(L.CARDS),
  facts: z.array(replicatedFactSchema).max(L.FACTS),
});

export const remoteRecallHitSchema = z.object({
  episodeId: id(),
  sessionId: id(),
  workspaceId: short(),
  gitAlias: short().optional(),
  /** Overwritten by the hub with the sending socket's machine; never trusted. */
  machineId: z.string().max(L.ID),
  machineLabel: z.string().max(L.ID).optional(),
  /** The episode's workstream on the satellite, so the hub can withhold a closed one's text. */
  workstreamId: z.string().max(64).optional(),
  summary: z.string().max(L.TEXT),
  kind: z.string().max(64),
  toolName: z.string().max(L.SHORT).optional(),
  score: z.number().finite(),
  createdAt: z.number().finite(),
  hlc: hlc().optional(),
});

export const federationRecallResultSchema = z.object({
  type: z.literal("federation.recall.result"),
  requestId: id(),
  machineId: id(),
  hlc: hlc(),
  hits: z.array(remoteRecallHitSchema).max(L.HITS),
  error: z.string().max(L.SHORT * 4).optional(),
});

/**
 * Every dispatch report echoes the `generation` its assignment carried: the
 * hub applies it only to that claim, so a late report from an earlier run
 * never settles a later one.
 */
export const federationDispatchAckSchema = z.object({
  type: z.literal("federation.dispatch.ack"),
  taskId: id(),
  machineId: id(),
  generation: z.number().int().nonnegative(),
  accepted: z.boolean(),
  workerSessionId: id().optional(),
  error: z.string().max(L.TEXT).optional(),
  hlc: hlc(),
});

export const federationDispatchCompleteSchema = z.object({
  type: z.literal("federation.dispatch.complete"),
  taskId: id(),
  machineId: id(),
  generation: z.number().int().nonnegative(),
  status: z.enum(["done", "failed", "blocked"]),
  resultDigest: z.string().max(L.TEXT).optional(),
  error: z.string().max(L.TEXT).optional(),
  workerSessionId: id().optional(),
  hlc: hlc(),
});

export const federationDispatchReconcileSchema = z.object({
  type: z.literal("federation.dispatch.reconcile"),
  machineId: id(),
  activeWorkerIds: z.array(id()).max(L.WORKERS),
  /** Tasks still running (or finished, report not yet acknowledged) on the satellite. */
  activeTasks: z.array(taskRef()).max(L.WORKERS).optional(),
  hlc: hlc(),
});

export const machineMapEntrySchema = z.object({
  workspaceId: short(),
  gitAlias: short().optional(),
  branch: short().optional(),
  dirty: z.boolean().optional(),
  sessionCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  /** The workspace's workstream there, so the hub can withhold a closed one's names. */
  workstream: z.string().max(64).optional(),
});

export const federationMachineMapResultSchema = z.object({
  type: z.literal("federation.machine_map.result"),
  requestId: id(),
  machineId: id(),
  hlc: hlc(),
  workspaces: z.array(machineMapEntrySchema).max(L.WORKSPACES),
  activeSessions: z.number().int().nonnegative(),
  runningSessions: z.number().int().nonnegative(),
});

/**
 * A fresh token for a link that is about to expire. The hub verifies it as it
 * did the first and takes its expiry only when it is the same identity's and
 * tenant's; anything else changes nothing.
 */
export const federationReauthSchema = z.object({
  type: z.literal("federation.reauth"),
  machineId: id(),
  hlc: hlc(),
  token: z.string().min(1).max(L.TEXT),
});

export const satelliteInboundSchema = z.discriminatedUnion("type", [
  federationHelloSchema,
  federationReauthSchema,
  federationHeartbeatSchema,
  federationStateSchema,
  federationCardsSyncSchema,
  federationRecallResultSchema,
  federationDispatchAckSchema,
  federationDispatchCompleteSchema,
  federationDispatchReconcileSchema,
  federationMachineMapResultSchema,
]);

export type SatelliteInboundMsg = z.infer<typeof satelliteInboundSchema>;
export type ReplicatedCard = z.infer<typeof replicatedCardSchema>;
export type RemoteRecallHit = z.infer<typeof remoteRecallHitSchema>;
export type MachineMapWorkspace = z.infer<typeof machineMapEntrySchema>;

/** Hub → Satellite messages, validated by the satellite before it acts on one. */
export const hubOutboundSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("federation.hello.ack"),
    hubMachineId: id(),
    hlc: hlc(),
    cardWatermark: z.object({ lastHlc: hlc().nullable(), lastUpdatedAt: z.number().finite() }),
  }),
  z.object({
    type: z.literal("federation.recall.request"),
    requestId: id(),
    hlc: hlc(),
    query: z.string().max(L.TEXT),
    limit: z.number().int().min(1).max(L.HITS),
    workspaceId: short().optional(),
    gitAlias: short().optional(),
    workstream: z.string().max(64).optional(),
  }),
  z.object({
    type: z.literal("federation.dispatch.assign"),
    taskId: id(),
    generation: z.number().int().nonnegative(),
    kind: z.enum(["send", "spawn"]),
    shape: z.enum(["ship", "scout"]),
    targetSession: id().optional(),
    workdir: z.string().max(L.PATH).optional(),
    prompt: z.string().max(1_000_000),
    provider: z.string().max(64).optional(),
    model: short().optional(),
    workstream: z.string().max(64).optional(),
    /**
     * Always true: a hub-assigned worker is unattended work, so the satellite
     * runs it only inside an enforced sandbox, under its own workdir and
     * workstream rules, and refuses (acks `accepted: false`) otherwise.
     */
    requireSandbox: z.literal(true),
    /** The ZeroID subject that queued it on the hub (for the satellite's audit). */
    createdBy: short(),
    hlc: hlc(),
  }),
  /** The hub has the completion report for this claim: the satellite may forget it. */
  z.object({
    type: z.literal("federation.dispatch.complete.ack"),
    taskId: id(),
    generation: z.number().int().nonnegative(),
    hlc: hlc(),
  }),
  z.object({
    type: z.literal("federation.interrupt"),
    sessionId: id(),
    hlc: hlc(),
  }),
  z.object({
    type: z.literal("federation.machine_map.request"),
    requestId: id(),
    hlc: hlc(),
  }),
]);

export type HubOutboundMsg = z.infer<typeof hubOutboundSchema>;
export type DispatchAssignMsg = Extract<HubOutboundMsg, { type: "federation.dispatch.assign" }>;

export interface FederatedSessionRecord extends FleetSessionView {
  machineId: string;
  machineLabel: string;
  /** The tenant of the satellite link's verified token — never from the payload. */
  accountId: string;
  projectId: string;
}

/** A caller's tenant: every remote read and action is scoped to one. */
export interface FederationTenant {
  accountId: string;
  projectId: string;
}

export interface UnavailableMachine {
  machineId: string;
  label: string;
  reason: "offline" | "stale" | "timeout" | "error";
}

export interface ScatterRecallResult {
  hits: RemoteRecallHit[];
  unavailableMachines: UnavailableMachine[];
}

export interface MachineMapReport {
  machine: MachineWire;
  workspaces: MachineMapWorkspace[];
  activeSessions: number;
  runningSessions: number;
}

export interface ConnectedSatelliteInfo {
  machineId: string;
  label: string;
  identitySub: string;
  trustLevel: MachineTrustLevel;
  capabilities?: MachineCapabilitiesWire;
  lastSeenAt: number;
}

export type { FleetSessionView, SessionCard, Fact };
