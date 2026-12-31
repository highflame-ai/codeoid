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

export const federationCapabilitiesSchema = z.object({
  providers: z.array(z.string()).optional(),
  gpu: z.boolean().optional(),
  os: z.string().optional(),
  arch: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export const federationHelloSchema = z.object({
  type: z.literal("federation.hello"),
  machineId: z.string().min(1).max(128),
  label: z.string().min(1).max(128),
  bootId: z.string().min(1).max(128),
  hlc: z.string().min(1).max(256),
  role: z.literal("satellite"),
  capabilities: federationCapabilitiesSchema.optional(),
});

export const federationHeartbeatSchema = z.object({
  type: z.literal("federation.heartbeat"),
  machineId: z.string().min(1).max(128),
  hlc: z.string().min(1).max(256),
  activeWorkerIds: z.array(z.string()).optional(),
});

export const federationSessionViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  workdir: z.string(),
  workspaceId: z.string(),
  status: z.string(),
  role: z.enum(["conductor", "worker"]).optional(),
  providerId: z.string(),
  model: z.string().optional(),
  attachedClients: z.number().int().nonnegative(),
  createdAt: z.string(),
  workstream: z.string().optional(),
});

export const federationStateSchema = z.object({
  type: z.literal("federation.state"),
  machineId: z.string().min(1).max(128),
  hlc: z.string().min(1).max(256),
  sessions: z.array(federationSessionViewSchema),
});

export const replicatedCardSchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  repo: z.string().optional(),
  branch: z.string().optional(),
  task: z.string().optional(),
  state: z.string().optional(),
  lastAction: z.string().optional(),
  openThreads: z.array(z.string()),
  entities: z.array(z.string()),
  gitAlias: z.string().optional(),
  hlc: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const replicatedFactSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  subject: z.string(),
  predicate: z.string(),
  object: z.string(),
  validAt: z.number(),
  invalidAt: z.number().nullable(),
  createdAt: z.number(),
  expiredAt: z.number().nullable(),
  hlc: z.string().optional(),
});

export const federationCardsSyncSchema = z.object({
  type: z.literal("federation.cards.sync"),
  machineId: z.string().min(1).max(128),
  hlc: z.string().min(1).max(256),
  cards: z.array(replicatedCardSchema),
  facts: z.array(replicatedFactSchema),
});

export const remoteRecallHitSchema = z.object({
  episodeId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  gitAlias: z.string().optional(),
  machineId: z.string(),
  machineLabel: z.string().optional(),
  summary: z.string(),
  kind: z.string(),
  toolName: z.string().optional(),
  score: z.number(),
  createdAt: z.number(),
  hlc: z.string().optional(),
});

export const federationRecallResultSchema = z.object({
  type: z.literal("federation.recall.result"),
  requestId: z.string(),
  machineId: z.string(),
  hlc: z.string(),
  hits: z.array(remoteRecallHitSchema),
  error: z.string().optional(),
});

export const federationDispatchAckSchema = z.object({
  type: z.literal("federation.dispatch.ack"),
  taskId: z.string(),
  machineId: z.string(),
  accepted: z.boolean(),
  workerSessionId: z.string().optional(),
  error: z.string().optional(),
  hlc: z.string(),
});

export const federationDispatchCompleteSchema = z.object({
  type: z.literal("federation.dispatch.complete"),
  taskId: z.string(),
  machineId: z.string(),
  status: z.enum(["done", "failed", "blocked"]),
  resultDigest: z.string().optional(),
  error: z.string().optional(),
  workerSessionId: z.string().optional(),
  hlc: z.string(),
});

export const federationDispatchReconcileSchema = z.object({
  type: z.literal("federation.dispatch.reconcile"),
  machineId: z.string(),
  activeWorkerIds: z.array(z.string()),
  hlc: z.string(),
});

export const machineMapEntrySchema = z.object({
  workspaceId: z.string(),
  gitAlias: z.string().optional(),
  branch: z.string().optional(),
  dirty: z.boolean().optional(),
  sessionCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
});

export const federationMachineMapResultSchema = z.object({
  type: z.literal("federation.machine_map.result"),
  requestId: z.string(),
  machineId: z.string(),
  hlc: z.string(),
  workspaces: z.array(machineMapEntrySchema),
  activeSessions: z.number().int().nonnegative(),
  runningSessions: z.number().int().nonnegative(),
});

export const satelliteInboundSchema = z.discriminatedUnion("type", [
  federationHelloSchema,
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

/** Hub → Satellite messages. */
export type HubOutboundMsg =
  | {
      type: "federation.hello.ack";
      hubMachineId: string;
      hlc: string;
      cardWatermark: { lastHlc: string | null; lastUpdatedAt: number };
    }
  | {
      type: "federation.recall.request";
      requestId: string;
      hlc: string;
      query: string;
      limit: number;
      workspaceId?: string;
      gitAlias?: string;
    }
  | {
      type: "federation.dispatch.assign";
      taskId: string;
      kind: "send" | "spawn";
      shape: "ship" | "scout";
      targetSession?: string;
      workdir?: string;
      prompt: string;
      provider?: string;
      model?: string;
      workstream?: string;
      hlc: string;
    }
  | {
      type: "federation.interrupt";
      sessionId: string;
      hlc: string;
    }
  | {
      type: "federation.machine_map.request";
      requestId: string;
      hlc: string;
    };

export interface FederatedSessionRecord extends FleetSessionView {
  machineId: string;
  machineLabel: string;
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
