/**
 * Settings → Connections (docs/mcp-control.md, "Connect Claude as a
 * connector"): sign-ins to /mcp/control waiting for you, by the pairing code
 * their page shows, and the connections you approved. A connection acts as
 * you, delegated: it can create, prompt and stop sessions, never change
 * settings or approve a tool call; revoking one stops its tokens at once.
 */

import { type Component, For, Show, createSignal, onCleanup, onMount } from "solid-js";

import { approveMcpConnection, denyMcpConnection, fetchMcpConnections, mcpConnectionsState, revokeMcpConnection } from "../state/mcp-connections";

const label = "text-[11px] font-medium uppercase tracking-wider text-fg-faint";
const button =
  "rounded border border-border bg-bg px-2.5 py-1 text-[12px] text-fg-muted transition hover:border-accent/40 hover:text-fg disabled:opacity-50";
const primary = "rounded border border-accent/50 bg-accent/10 px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent/20 disabled:opacity-50";

function when(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString() : "never";
}

export const McpConnectionsPanel: Component = () => {
  // A sign-in waits on this page while someone looks at its code: check for new ones while it's open.
  onMount(() => {
    void fetchMcpConnections();
    const t = setInterval(() => void fetchMcpConnections(), 4000);
    onCleanup(() => clearInterval(t));
  });
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [autonomous, setAutonomous] = createSignal<Record<string, boolean>>({});
  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="space-y-4">
      <div>
        <h3 class="text-[15px] font-semibold text-fg">Connections</h3>
        <p class="mt-1 text-[12px] text-fg-muted">
          Apps that sign in to drive your sessions over MCP, such as a Claude connector (the Claude apps, Claude Duet). Each acts as you,
          delegated: it can create, prompt and stop sessions, but never change settings or approve a tool call; those still come to you.
        </p>
      </div>

      <Show when={mcpConnectionsState().loaded && !mcpConnectionsState().enabled}>
        <p class="rounded border border-border bg-bg-subtle/40 p-3 text-[12px] text-fg-muted">
          OAuth sign-in is off. Turn on <span class="font-mono">mcpControl.oauth.enabled</span> and set{" "}
          <span class="font-mono">mcpControl.oauth.publicUrl</span> under Remote control, then restart.
        </p>
      </Show>

      <Show when={error() ?? mcpConnectionsState().error}>
        {(e) => <p class="text-[12px] text-danger">{e()}</p>}
      </Show>

      <section>
        <h4 class={label}>Waiting for you</h4>
        <Show when={mcpConnectionsState().pending.length > 0} fallback={<p class="mt-1 text-[12px] text-fg-faint">No sign-in is waiting.</p>}>
          <ul class="mt-2 flex flex-col divide-y divide-border/60 rounded border border-border">
            <For each={mcpConnectionsState().pending}>
              {(p) => (
                <li class="flex flex-wrap items-center gap-3 p-3" aria-label={`Sign-in ${p.code}`}>
                  <span class="font-mono text-lg font-semibold tracking-widest text-fg">{p.code}</span>
                  <span class="min-w-0 flex-1 text-[12px] text-fg-muted">
                    <span class="text-fg">{p.clientName}</span> · returns to <span class="font-mono">{p.redirectHost}</span> · expires{" "}
                    {new Date(p.expiresAt).toLocaleTimeString()}
                  </span>
                  <label class="flex items-center gap-1.5 text-[12px] text-fg-muted">
                    <input
                      type="checkbox"
                      checked={autonomous()[p.code] === true}
                      onChange={(e) => setAutonomous((a) => ({ ...a, [p.code]: e.currentTarget.checked }))}
                    />
                    also autonomous sessions (sandboxed)
                  </label>
                  <button type="button" class={primary} disabled={busy()} onClick={() => {
                      const auto = autonomous()[p.code] === true;
                      void run(() => approveMcpConnection(p.code, auto));
                    }}
                  >
                    Approve
                  </button>
                  <button type="button" class={button} disabled={busy()} onClick={() => void run(() => denyMcpConnection(p.code))}>
                    Decline
                  </button>
                </li>
              )}
            </For>
          </ul>
          <p class="mt-1 text-[11px] text-fg-faint">Approve only a code you see on the sign-in page right now.</p>
        </Show>
      </section>

      <section>
        <h4 class={label}>Connected</h4>
        <Show when={mcpConnectionsState().connections.length > 0} fallback={<p class="mt-1 text-[12px] text-fg-faint">No connections.</p>}>
          <ul class="mt-2 flex flex-col divide-y divide-border/60 rounded border border-border">
            <For each={mcpConnectionsState().connections}>
              {(c) => (
                <li class="flex flex-wrap items-center gap-3 p-3" aria-label={`Connection ${c.clientName}`}>
                  <span class="min-w-0 flex-1 text-[12px] text-fg-muted">
                    <span class="text-fg">{c.clientName}</span> · {c.autonomous ? "operate + autonomous" : "operate"} · since {when(c.createdAt)} · last
                    used {when(c.lastUsedAt)}
                  </span>
                  <button type="button" class={button} disabled={busy()} onClick={() => void run(() => revokeMcpConnection(c.id))}>
                    Revoke
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  );
};
