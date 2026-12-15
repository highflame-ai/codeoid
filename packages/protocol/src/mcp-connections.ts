/**
 * Connections to `/mcp/control` through its OAuth front door (a claude.ai
 * connector: the Claude apps, Claude Duet). A connection's sign-in shows a
 * pairing code; its owner approves it here. Every message needs
 * settings:write and the owner's own (undelegated) token.
 */

/**
 * A sign-in waiting for its owner's approval. Its pairing code is not here:
 * it is shown only on the sign-in page, and approving means typing it, so an
 * approval proves the owner is looking at that page.
 */
export interface McpConnectionPending {
  clientId: string;
  clientName: string;
  /** Where it returns after signing in (claude.ai for a connector). */
  redirectHost: string;
  createdAt: number;
  expiresAt: number;
}

/** An approved connection. */
export interface McpConnectionInfo {
  id: string;
  clientId: string;
  clientName: string;
  scopes: string[];
  /** May put a session it starts in autonomous mode (sandboxed). */
  autonomous: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

/** The caller's connections and the sign-ins waiting. Replies `mcp.connections.list.result`. */
export interface McpConnectionsListMsg {
  type: "mcp.connections.list";
  id: string;
}

export interface McpConnectionsListResultMsg {
  type: "mcp.connections.list.result";
  requestId: string;
  /** False when the daemon doesn't serve the OAuth front door (`mcpControl.oauth`). */
  enabled: boolean;
  pending: McpConnectionPending[];
  connections: McpConnectionInfo[];
}

/** Approve the sign-in whose page shows `code` (typed by the owner). Replies `mcp.connections.approve.result`. */
export interface McpConnectionsApproveMsg {
  type: "mcp.connections.approve";
  id: string;
  code: string;
  /** Let it start sessions in autonomous mode (only where the session's OS sandbox runs). */
  autonomous?: boolean;
}

export interface McpConnectionsApproveResultMsg {
  type: "mcp.connections.approve.result";
  requestId: string;
  connection: McpConnectionInfo;
}

/** Decline the sign-in showing `code`. Replies `response.ok`. */
export interface McpConnectionsDenyMsg {
  type: "mcp.connections.deny";
  id: string;
  code: string;
}

/** Revoke a connection: its tokens stop working at once. Replies `response.ok`. */
export interface McpConnectionsRevokeMsg {
  type: "mcp.connections.revoke";
  id: string;
  connectionId: string;
}
