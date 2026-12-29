/**
 * Settings → Connections (docs/mcp-control.md, "Connect Claude as a
 * connector"): approve a sign-in to /mcp/control by typing the code its page
 * shows (the list never carries the code, so an approval proves you're looking
 * at the page your own sign-in opened), and revoke connections. A connection
 * acts as you, delegated: it can create, prompt and stop sessions, never
 * change settings or approve a tool call; revoking one stops its tokens at once.
 * Two more permissions are each off unless you turn them on, when approving or
 * later: git (your connected remotes, for sessions it makes) and unsandboxed
 * (prompting your autonomous sessions no enforced sandbox holds), which says
 * what it means and asks again first.
 */

import { type Component, For, Index, Show, createSignal, onCleanup, onMount } from "solid-js";

import { approveMcpConnection, denyMcpConnection, fetchMcpConnections, mcpConnectionsState, permitMcpConnection, revokeMcpConnection } from "../state/mcp-connections";

const label = "text-[11px] font-medium uppercase tracking-wider text-fg-faint";
const button =
  "rounded border border-border bg-bg px-2.5 py-1 text-[12px] text-fg-muted transition hover:border-accent/40 hover:text-fg disabled:opacity-50";
const primary = "rounded border border-accent/50 bg-accent/10 px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent/20 disabled:opacity-50";
const input = "w-40 rounded border border-border bg-bg px-2 py-1 font-mono text-[13px] uppercase tracking-widest text-fg placeholder:normal-case placeholder:tracking-normal";

function when(ms: number | null): string {
  return ms ? new Date(ms).toLocaleString() : "never";
}

const GIT_LABEL = "git: sessions it makes use the remotes you connected";
const GIT_MEANS =
  "Sessions it makes may fetch from the git remotes you connected (codeoid sandbox git connect), push branches of their own, and open pull requests as you where you connected one for that. In autonomous mode they do it without asking you.";
const UNSANDBOXED_LABEL = "your autonomous sessions without a sandbox";
const UNSANDBOXED_MEANS =
  "Whatever it asks one of these sessions to do runs as you on this machine, with your files and logins: your autonomous sessions that have no enforced sandbox, or have Docker access or your home as their workspace. Revoke the connection if you lose the app it belongs to.";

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
  const [git, setGit] = createSignal(false);
  const [unsandboxed, setUnsandboxed] = createSignal(false);
  // The connection whose "without a sandbox" was just ticked: allowed only on a second, explained, yes.
  const [asking, setAsking] = createSignal<string | null>(null);
  let askedFrom: HTMLInputElement | undefined;
  const dontAllow = (): void => {
    setAsking(null);
    askedFrom?.focus();
  };
  const permit = (id: string, change: { git?: boolean; unsandboxed?: boolean }): void => {
    setAsking(null);
    void run(async () => {
      const g = await permitMcpConnection(id, change);
      return `${g.clientName}: changed.`;
    });
  };
  const run = async (fn: () => Promise<string | undefined>, typed = false): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const done = await fn();
      // Only what was typed for a sign-in just answered: a change to a connection leaves one half typed as it is.
      if (typed) {
        setCode("");
        setAutonomous(false);
        setGit(false);
        setUnsandboxed(false);
      }
      if (done) setNotice(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const approve = (): void => {
    const c = code().trim();
    const allow = { autonomous: autonomous(), git: git(), unsandboxed: autonomous() && unsandboxed() };
    if (!c) return;
    void run(async () => {
      const g = await approveMcpConnection(c, allow);
      return `Approved ${g.clientName}. Its sign-in page returns to it by itself.`;
    }, true);
  };
  const decline = (): void => {
    const c = code().trim();
    if (!c) return;
    void run(async () => {
      await denyMcpConnection(c);
      return "Declined.";
    }, true);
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
            <label class="flex items-center gap-1.5 text-[12px] text-fg-muted">
              <input type="checkbox" checked={git()} onChange={(e) => setGit(e.currentTarget.checked)} />
              also {GIT_LABEL}
            </label>
            <label class="flex items-center gap-1.5 text-[12px] text-fg-muted" title={autonomous() ? undefined : "Goes with autonomous sessions"}>
              <input type="checkbox" checked={autonomous() && unsandboxed()} disabled={!autonomous()} onChange={(e) => setUnsandboxed(e.currentTarget.checked)} />
              also {UNSANDBOXED_LABEL}
            </label>
            <button type="submit" class={primary} disabled={busy() || !code().trim()}>
              Approve
            </button>
            <button type="button" class={button} disabled={busy() || !code().trim()} onClick={decline}>
              Decline
            </button>
          </form>
          <Show when={git()}>
            <p class="mt-1 text-[12px] text-fg-muted">{GIT_MEANS}</p>
          </Show>
          <Show when={autonomous() && unsandboxed()}>
            <p class="mt-1 text-[12px] text-danger">{UNSANDBOXED_MEANS}</p>
          </Show>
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
            {/* Index: a row stays as it is (its focus too) when the list is read again. */}
            <Index each={mcpConnectionsState().connections}>
              {(c) => (
                <li class="flex flex-wrap items-center gap-3 p-3" aria-label={`Connection ${c().clientName}`}>
                  <span class="min-w-0 flex-1 text-[12px] text-fg-muted">
                    <span class="text-fg">{c().clientName}</span> · {["operate", c().autonomous && "autonomous", c().git && "git", c().unsandboxed && "unsandboxed"].filter(Boolean).join(" + ")} · since {when(c().createdAt)} · last
                    used {when(c().lastUsedAt)}
                  </span>
                  <button
                    type="button"
                    class={button}
                    disabled={busy()}
                    onClick={() => {
                      const id = c().id;
                      void run(async () => {
                        await revokeMcpConnection(id);
                        return "Revoked.";
                      });
                    }}
                  >
                    Revoke
                  </button>
                  <div class="flex w-full flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-fg-muted">
                    <label class="flex items-center gap-1.5" title={GIT_MEANS}>
                      <input
                        type="checkbox"
                        checked={c().git === true}
                        aria-disabled={busy()}
                        onChange={(e) => {
                          const on = e.currentTarget.checked;
                          // Shown as the daemon has it, never as clicked. Not `disabled` while busy: that would drop its focus.
                          e.currentTarget.checked = c().git === true;
                          if (busy()) return;
                          permit(c().id, { git: on });
                        }}
                      />
                      {GIT_LABEL}
                    </label>
                    <label class="flex items-center gap-1.5" title={c().autonomous ? undefined : "Only for a connection approved with autonomous sessions"}>
                      <input
                        type="checkbox"
                        checked={c().unsandboxed === true}
                        disabled={!c().autonomous && !c().unsandboxed}
                        aria-disabled={busy()}
                        onChange={(e) => {
                          const on = e.currentTarget.checked;
                          e.currentTarget.checked = c().unsandboxed === true;
                          if (busy()) return;
                          askedFrom = e.currentTarget;
                          if (on) setAsking(c().id);
                          else permit(c().id, { unsandboxed: false });
                        }}
                      />
                      {UNSANDBOXED_LABEL}
                    </label>
                  </div>
                  <Show when={asking() === c().id}>
                    <div
                      class="w-full rounded border border-danger/40 p-2 text-[12px]"
                      role="alertdialog"
                      aria-label="Allow without a sandbox"
                      // Native, so the drawer's own Escape (on the window) doesn't close it too.
                      on:keydown={(e: KeyboardEvent) => {
                        if (e.key !== "Escape") return;
                        e.stopPropagation();
                        dontAllow();
                      }}
                    >
                      <p class="text-danger">{UNSANDBOXED_MEANS}</p>
                      <div class="mt-2 flex gap-2">
                        <button type="button" class={button} disabled={busy()} onClick={() => {
                          permit(c().id, { unsandboxed: true });
                          askedFrom?.focus();
                        }}>
                          Allow
                        </button>
                        <button type="button" class={button} ref={(el) => queueMicrotask(() => el.focus())} onClick={dontAllow}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  </Show>
                </li>
              )}
            </Index>
          </ul>
        </Show>
      </section>
    </div>
  );
};
