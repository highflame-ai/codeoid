/**
 * Connections through /mcp/control's OAuth sign-in (a claude.ai connector,
 * Claude Duet) — client half (protocol: mcp-connections.ts). The owner's own
 * token lists them, approves a sign-in by its pairing code, declines it, and
 * revokes a connection. Every change refetches the list.
 */

import { createSignal } from "solid-js";

import { getClient, newRequestId, request } from "./connection";
import type { McpConnectionInfo, McpConnectionPending, McpConnectionsApproveResultMsg, McpConnectionsListResultMsg } from "../protocol/types";

interface ConnectionsState {
  loaded: boolean;
  enabled: boolean;
  pending: McpConnectionPending[];
  connections: McpConnectionInfo[];
  error: string | null;
}

const EMPTY: ConnectionsState = { loaded: false, enabled: false, pending: [], connections: [], error: null };
const [state, setState] = createSignal<ConnectionsState>(EMPTY);

export const mcpConnectionsState = state;

export function _resetMcpConnectionsForTest(): void {
  setState(EMPTY);
}

export async function fetchMcpConnections(): Promise<void> {
  try {
    const id = newRequestId();
    const res = await getClient().request<McpConnectionsListResultMsg>(
      { type: "mcp.connections.list", id },
      { waitForResult: (m) => (m.type === "mcp.connections.list.result" && m.requestId === id ? m : undefined) },
    );
    setState({ loaded: true, enabled: res.enabled, pending: res.pending, connections: res.connections, error: null });
  } catch (e) {
    setState((s) => ({ ...s, loaded: true, error: e instanceof Error ? e.message : String(e) }));
  }
}

/** What the owner allows a connection besides operating their sessions: each off unless ticked. */
export interface ConnectionPermissions {
  autonomous: boolean;
  git: boolean;
  unsandboxed: boolean;
}

/** Approve the sign-in showing `code`. Throws with the daemon's reason (no such code, expired). */
export async function approveMcpConnection(code: string, allow: ConnectionPermissions): Promise<McpConnectionInfo> {
  const id = newRequestId();
  const res = await getClient().request<McpConnectionsApproveResultMsg>(
    { type: "mcp.connections.approve", id, code, ...(allow.autonomous ? { autonomous: true } : {}), ...(allow.git ? { git: true } : {}), ...(allow.unsandboxed ? { unsandboxed: true } : {}) },
    { waitForResult: (m) => (m.type === "mcp.connections.approve.result" && m.requestId === id ? m : undefined) },
  );
  await fetchMcpConnections();
  return res.connection;
}

/** Change what a live connection may do; what isn't named stays. Throws with the daemon's reason. */
export async function permitMcpConnection(connectionId: string, change: { git?: boolean; unsandboxed?: boolean }): Promise<McpConnectionInfo> {
  const id = newRequestId();
  const res = await getClient().request<McpConnectionsApproveResultMsg>(
    { type: "mcp.connections.permit", id, connectionId, ...change },
    { waitForResult: (m) => (m.type === "mcp.connections.approve.result" && m.requestId === id ? m : undefined) },
  );
  await fetchMcpConnections();
  return res.connection;
}

export async function denyMcpConnection(code: string): Promise<void> {
  await request({ type: "mcp.connections.deny", id: newRequestId(), code });
  await fetchMcpConnections();
}

export async function revokeMcpConnection(connectionId: string): Promise<void> {
  await request({ type: "mcp.connections.revoke", id: newRequestId(), connectionId });
  await fetchMcpConnections();
}
