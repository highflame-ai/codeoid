// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  approve: vi.fn((_code: string, _autonomous: boolean) => Promise.resolve({ clientName: "Claude" })),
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
    pending: [{ clientId: "c1", clientName: "Claude", redirectHost: "claude.ai", createdAt: 1, expiresAt: Date.now() + 60_000 }],
    connections: [{ id: "g1", clientId: "c0", clientName: "Claude Duet", scopes: [], autonomous: true, createdAt: 1, lastUsedAt: null }],
  }),
}));

import { McpConnectionsPanel } from "./McpConnectionsPanel";

afterEach(() => {
  cleanup();
  for (const f of Object.values(calls)) f.mockClear();
});

describe("McpConnectionsPanel", () => {
  it("never shows a waiting sign-in's code: approving means typing it", async () => {
    const r = render(() => <McpConnectionsPanel />);
    expect(r.getByLabelText("Sign-ins waiting").textContent).toContain("Claude");
    const approve = r.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.input(r.getByLabelText("Code from the sign-in page"), { target: { value: "abcd-2345" } });
    fireEvent.submit(r.getByRole("form", { name: "Approve a sign-in" }));
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("abcd-2345", false));
  });

  it("approves with autonomy only when ticked", async () => {
    const r = render(() => <McpConnectionsPanel />);
    fireEvent.input(r.getByLabelText("Code from the sign-in page"), { target: { value: "ABCD-2345" } });
    fireEvent.click(r.getByRole("checkbox"));
    fireEvent.submit(r.getByRole("form", { name: "Approve a sign-in" }));
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("ABCD-2345", true));
  });

  it("declines a typed code and revokes a connection", async () => {
    const r = render(() => <McpConnectionsPanel />);
    fireEvent.input(r.getByLabelText("Code from the sign-in page"), { target: { value: "ABCD-2345" } });
    fireEvent.click(r.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(calls.deny).toHaveBeenCalledWith("ABCD-2345"));
    await waitFor(() => expect((r.getByRole("button", { name: "Revoke" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(r.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.revoke).toHaveBeenCalledWith("g1"));
    expect(r.getByLabelText("Connection Claude Duet").textContent).toContain("operate + autonomous");
  });
});
