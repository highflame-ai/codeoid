// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  approve: vi.fn((_code: string, _allow: unknown) => Promise.resolve({ clientName: "Claude" })),
  deny: vi.fn((_code: string) => Promise.resolve()),
  permit: vi.fn((_id: string, _change: unknown) => Promise.resolve({ clientName: "Claude Duet" })),
  revoke: vi.fn((_id: string) => Promise.resolve()),
}));

vi.mock("../state/mcp-connections", () => ({
  fetchMcpConnections: vi.fn(() => Promise.resolve()),
  approveMcpConnection: calls.approve,
  denyMcpConnection: calls.deny,
  permitMcpConnection: calls.permit,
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
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("abcd-2345", { autonomous: false, git: false, unsandboxed: false }));
  });

  it("approves with autonomy only when ticked", async () => {
    const r = render(() => <McpConnectionsPanel />);
    fireEvent.input(r.getByLabelText("Code from the sign-in page"), { target: { value: "ABCD-2345" } });
    // "Without a sandbox" goes with autonomy: it can't be ticked alone.
    expect((r.getByLabelText(/^also your autonomous sessions without a sandbox/) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(r.getByLabelText(/^also autonomous sessions/));
    fireEvent.submit(r.getByRole("form", { name: "Approve a sign-in" }));
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("ABCD-2345", { autonomous: true, git: false, unsandboxed: false }));
  });

  it("approves with git and without a sandbox only when each is ticked, saying what they mean", async () => {
    const r = render(() => <McpConnectionsPanel />);
    fireEvent.input(r.getByLabelText("Code from the sign-in page"), { target: { value: "ABCD-2345" } });
    fireEvent.click(r.getByLabelText(/^also autonomous sessions/));
    fireEvent.click(r.getByLabelText(/^also git/));
    fireEvent.click(r.getByLabelText(/^also your autonomous sessions without a sandbox/));
    expect(r.container.textContent).toContain("runs as you on this machine");
    expect(r.container.textContent).toContain("open pull requests as you");
    fireEvent.submit(r.getByRole("form", { name: "Approve a sign-in" }));
    await waitFor(() => expect(calls.approve).toHaveBeenCalledWith("ABCD-2345", { autonomous: true, git: true, unsandboxed: true }));
  });

  it("changes a live connection: git at once; without a sandbox only after a second yes", async () => {
    const r = render(() => <McpConnectionsPanel />);
    const gitBox = r.getByLabelText(/^git: sessions it makes/) as HTMLInputElement;
    expect(gitBox.checked).toBe(false);
    fireEvent.click(gitBox);
    await waitFor(() => expect(calls.permit).toHaveBeenCalledWith("g1", { git: true }));
    calls.permit.mockClear();
    const loose = r.getByLabelText(/^your autonomous sessions without a sandbox/) as HTMLInputElement;
    await waitFor(() => expect(loose.disabled).toBe(false));
    fireEvent.click(loose);
    expect(calls.permit).not.toHaveBeenCalled();
    expect(loose.checked).toBe(false);
    // Asked with Cancel in focus; Escape answers no, for this alone, and the focus goes back.
    await waitFor(() => expect(document.activeElement).toBe(r.getByRole("button", { name: "Cancel" })));
    const drawer = vi.fn();
    window.addEventListener("keydown", drawer);
    fireEvent.keyDown(r.getByRole("button", { name: "Cancel" }), { key: "Escape" });
    window.removeEventListener("keydown", drawer);
    expect(drawer).not.toHaveBeenCalled();
    expect(r.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(loose);
    fireEvent.click(loose);
    fireEvent.click(r.getByRole("button", { name: "Cancel" }));
    expect(calls.permit).not.toHaveBeenCalled();
    fireEvent.click(loose);
    fireEvent.click(r.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(calls.permit).toHaveBeenCalledWith("g1", { unsandboxed: true }));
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
