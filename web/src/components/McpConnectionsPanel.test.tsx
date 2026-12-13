// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  approve: vi.fn((_code: string, _autonomous: boolean) => Promise.resolve({})),
  deny: vi.fn((_code: string) => Promise.resolve()),
  revoke: vi.fn((_id: string) => Promise.resolve()),
}));

vi.mock("../state/mcp-connections", () => ({
  fetchMcpConnections: vi.fn(() => Promise.resolve()),
  approveMcpConnection: calls.approve,
  denyMcpConnection: calls.deny,
  revokeMcpConnection: calls.revoke,
  mcpConnectionsState: () => ({
    loaded: true,
    enabled: true,
    error: null,
    pending: [{ code: "ABCD-2345", clientId: "c1", clientName: "Claude", redirectHost: "claude.ai", createdAt: 1, expiresAt: Date.now() + 60_000 }],
    connections: [{ id: "g1", clientId: "c0", clientName: "Claude Duet", scopes: [], autonomous: true, createdAt: 1, lastUsedAt: null }],
  }),
}));

import { McpConnectionsPanel } from "./McpConnectionsPanel";

afterEach(() => {
  cleanup();
  for (const f of Object.values(calls)) f.mockClear();
});

describe("McpConnectionsPanel", () => {
  it("approves a sign-in by its code, operate only unless autonomy is ticked", async () => {
    const r = render(() => <McpConnectionsPanel />);
    const row = r.getByLabelText("Sign-in ABCD-2345");
    fireEvent.click(row.querySelector("button") as HTMLButtonElement);
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("ABCD-2345", false));
    fireEvent.click(r.getByRole("checkbox"));
    fireEvent.click(row.querySelector("button") as HTMLButtonElement);
    await waitFor(() => expect(calls.approve).toHaveBeenLastCalledWith("ABCD-2345", true));
  });

  it("declines a sign-in and revokes a connection", async () => {
    const r = render(() => <McpConnectionsPanel />);
    fireEvent.click(r.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(calls.deny).toHaveBeenCalledWith("ABCD-2345"));
    fireEvent.click(r.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.revoke).toHaveBeenCalledWith("g1"));
    expect(r.getByLabelText("Connection Claude Duet").textContent).toContain("operate + autonomous");
  });
});
