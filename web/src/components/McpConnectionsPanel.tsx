/**
 * Settings → Connections (docs/mcp-control.md, "Connect Claude as a
 * connector"): approve a sign-in to /mcp/control by typing the code its page
 * shows (the list never carries the code, so an approval proves you're looking
 * at the page your own sign-in opened), and revoke connections. A connection
 * acts as you, delegated: it can create, prompt and stop sessions, never
 * change settings or approve a tool call; revoking one stops its tokens at once.
 */

import { type Component, For, Show, createSignal, onCleanup, onMount } from "solid-js";

import { approveMcpConnection, denyMcpConnection, fetchMcpConnections, mcpConnectionsState, revokeMcpConnection } from "../state/mcp-connections";

const label = "text-[11px] font-medium uppercase tracking-wider text-fg-faint";
const button =
  "rounded border border-border bg-bg px-2.5 py-1 text-[12px] text-fg-muted transition hover:border-accent/40 hover:text-fg disabled:opacity-50";
const primary = "rounded border border-accent/50 bg-accent/10 px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent/20 disabled:opacity-50";
const input = "w-40 rounded border border-border bg-bg px-2 py-1 font-mono text-[13px] uppercase tracking-widest text-fg placeholder:normal-case placeholder:tracking-normal";

function when(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString() : "never";
}

export const McpConnectionsPanel: Component = () => {
  // A sign-in waits while you look at its page: check for new ones while this is open and sign-in is on.
  onMount(() => {
    void fetchMcpConnections();
    const t = setInterval(() => {
      const s = mcpConnectionsState();
      if (!s.loaded || s.enabled) void fetchMcpConnections();
    }, 4000);
    onCleanup(() => clearInterval(t));
  });
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [code, setCode] = createSignal("");
  const [autonomous, setAutonomous] = createSignal(false);
  const run = async (fn: () => Promise<string | undefined>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const done = await fn();
      setCode("");
      setAutonomous(false);
      if (done) setNotice(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const approve = (): void => {
    const c = code().trim();
    const auto = autonomous();
    if (!c) return;
    void run(async () => {
      const g = await approveMcpConnection(c, auto);
      return `Approved ${g.clientName}. Its sign-in page returns to it by itself.`;
    });
  };
  const decline = (): void => {
    const c = code().trim();
    if (!c) return;
    void run(async () => {
      await denyMcpConnection(c);
      return "Declined.";
    });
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

      <Show when={mcpConnectionsState().loaded && !mcpConnectionsState().error && !mcpConnectionsState().enabled}>
        <p class="rounded border border-border bg-bg-subtle/40 p-3 text-[12px] text-fg-muted">
          OAuth sign-in is off. Turn on <span class="font-mono">mcpControl.oauth.enabled</span> and set{" "}
          <span class="font-mono">mcpControl.oauth.publicUrl</span> (Fleet &amp; Dispatch → External control (MCP)), then restart.
        </p>
      </Show>

      <Show when={error() ?? mcpConnectionsState().error}>
        {(e) => <p class="text-[12px] text-danger">{e()}</p>}
      </Show>
      <Show when={notice()}>{(n) => <p class="text-[12px] text-fg-muted">{n()}</p>}</Show>

      <Show when={mcpConnectionsState().enabled}>
        <section>
          <h4 class={label}>Approve a sign-in</h4>
          <form
            aria-label="Approve a sign-in"
            class="mt-2 flex flex-wrap items-center gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              approve();
            }}
          >
            <input
              class={input}
              aria-label="Code from the sign-in page"
              placeholder="Code, e.g. K7QM-3XPD"
              autocomplete="off"
              spellcheck={false}
              maxLength={12}
              value={code()}
              onInput={(e) => setCode(e.currentTarget.value)}
            />
            <label class="flex items-center gap-1.5 text-[12px] text-fg-muted">
              <input type="checkbox" checked={autonomous()} onChange={(e) => setAutonomous(e.currentTarget.checked)} />
              also autonomous sessions (sandboxed)
            </label>
            <button type="submit" class={primary} disabled={busy() || !code().trim()}>
              Approve
            </button>
            <button type="button" class={button} disabled={busy() || !code().trim()} onClick={decline}>
              Decline
            </button>
          </form>
          <p class="mt-1 text-[11px] text-fg-faint">Type the code shown on a sign-in page you opened yourself, just now. Never one someone sent you.</p>
          <Show when={mcpConnectionsState().pending.length > 0}>
            <ul class="mt-2 space-y-0.5 text-[12px] text-fg-muted" aria-label="Sign-ins waiting">
              <For each={mcpConnectionsState().pending}>
                {(p) => (
                  <li>
                    Waiting: <span class="text-fg">{p.clientName}</span> · returns to <span class="font-mono">{p.redirectHost}</span> · expires{" "}
                    {new Date(p.expiresAt).toLocaleTimeString()}
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>
      </Show>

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
                  <button
                    type="button"
                    class={button}
                    disabled={busy()}
                    onClick={() => {
                      const id = c.id;
                      void run(async () => {
                        await revokeMcpConnection(id);
                        return "Revoked.";
                      });
                    }}
                  >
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
