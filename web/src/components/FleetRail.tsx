/**
 * The conductor's fleet rail — the state-grouped board, docked beside its chat.
 *
 * conductor-frontends-design §4 makes this the primary fleet view: the
 * operator's job is triage, and lanes answer "who needs me / what is running /
 * what is ready to read" faster than a graph. All the classification lives in
 * `lib/fleet-lanes.ts`; this file is the renderer.
 *
 * §3.B is the other rule shaping it: every node is a REAL session, so clicking
 * one focuses that session's ordinary cockpit. "Take over" is not a feature
 * here — it is the existing attach flow, reached from a fleet node.
 */

import { Component, For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";

import { formatSessionCost, formatTokens } from "../lib/format";
import { formatLastSeen } from "../lib/fleet";
import type { MachineWire } from "../protocol/types";
import { costShare, fleetEconomics, type FleetEconomics } from "../lib/fleet-economics";
import { buildTimeline, groupByDay, type TimelineDay, type TimelineEntry, type TimelineKind } from "../lib/fleet-timeline";
import {
  groupIntoLanes,
  needsYouCount,
  type FleetLaneGroup,
  type FleetNode,
  type FleetNodeState,
} from "../lib/fleet-lanes";
import { fleetBoard, subscribeFleet, taskSession, unsubscribeFleet } from "../state/fleet";
import { focusSession } from "../state/sessions";
import { providerLabel } from "../state/providers";

/**
 * Semantic colours for the status vocabulary (§6). Deliberately separate from
 * the product accent, which is chrome: this is a signal system, and `awaiting`
 * must read as "you" rather than as "conductor".
 *
 * `working` is the only state that animates — motion is the scarcest signal on
 * screen, so spending it anywhere else would devalue it. `disconnected` is
 * quiet grey, never red: a dropped runner is a transport event, and colouring
 * it as an error trains the operator to ignore errors.
 */
const STATE_STYLE: Record<FleetNodeState, { cls: string; title: string }> = {
  awaiting: {
    cls: "border-warn/60 bg-warn/15 text-warn",
    title: "Waiting on you — an approval or a question is blocking this agent",
  },
  blocked: {
    cls: "border-danger/60 bg-danger/15 text-danger",
    title: "Blocked — hit the anti-spin failure limit and will not retry",
  },
  failed: {
    cls: "border-danger/50 bg-danger/10 text-danger",
    title: "Failed — the task errored",
  },
  working: {
    cls: "border-warn/50 bg-warn/10 text-warn animate-pulse",
    title: "Working — running a turn or a tool",
  },
  queued: {
    cls: "border-border bg-bg text-fg-muted",
    title: "Queued — accepted, waiting for a worker slot",
  },
  disconnected: {
    cls: "border-border bg-bg text-fg-faint",
    title: "Disconnected — the runner dropped. Not a failure; the dispatcher reconciles it",
  },
  done: {
    cls: "border-success/40 bg-success/10 text-success",
    title: "Done — the digest came back",
  },
  idle: { cls: "border-border bg-bg text-fg-faint", title: "Idle — settled and quiet" },
};

/**
 * The rail's lenses, in switch order. One list, so adding a lens is one entry
 * here rather than a hunt for every `"lanes" | "timeline"`.
 */
const FLEET_LENSES = [
  { id: "lanes", label: "Lanes", title: "What needs you now, grouped by state" },
  { id: "timeline", label: "Timeline", title: "What was dispatched when, and what came back" },
  { id: "machines", label: "Machines", title: "Federated machine roster, trust levels, and liveness" },
] as const;
type FleetLens = (typeof FLEET_LENSES)[number]["id"];

const FleetRail: Component = () => {
  onMount(() => void subscribeFleet());
  onCleanup(() => unsubscribeFleet());

  const board = fleetBoard;
  const lanes = createMemo<FleetLaneGroup[]>(() => {
    const b = board();
    return groupIntoLanes(b.tasks, (t) => taskSession(b, t));
  });
  const attention = createMemo(() => needsYouCount(lanes()));

  // Per-backend spend across the fleet the board actually describes: the
  // conductor plus the sessions it has dispatched to or spawned (§9's zoom
  // ABOVE a single session). Collapsed by default — it answers a question you
  // ask occasionally, and the lanes answer the one you ask constantly.
  const [showSpend, setShowSpend] = createSignal(false);

  // Which lens is showing. Lanes answer "what needs me now"; the timeline
  // answers "what happened" (§4). They are different questions, and the second
  // is badly served by a list that re-sorts itself by urgency.
  const [lens, setLens] = createSignal<FleetLens>("lanes");
  const timeline = createMemo(() => {
    const b = board();
    return groupByDay(buildTimeline(b.tasks, b.events, (t) => taskSession(b, t)));
  });
  const econ = createMemo<FleetEconomics>(() => {
    const b = board();
    return fleetEconomics(b.conductor ? [b.conductor, ...b.workers] : b.workers);
  });

  // Docked beside the chat from a tablet up; on a phone it would leave the chat (and the approval card
  // naming what a dispatch does) a sliver, so there the chat has the width and the fleet is in fleet_list.
  return (
    <aside class="hidden w-72 shrink-0 flex-col overflow-y-auto border-l border-border bg-bg-elev/40 md:flex">
      <header class="sticky top-0 z-10 space-y-1 border-b border-border bg-bg-elev/95 px-3 py-2 backdrop-blur">
        <div class="flex items-center gap-2">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Fleet</h3>
          <Show when={attention() > 0}>
            <span
              class="rounded-full border border-warn/60 bg-warn/15 px-1.5 font-mono text-[10px] text-warn"
              title={`${attention()} node(s) waiting on you`}
            >
              {attention()} needs you
            </span>
          </Show>
          <Show when={board().loading}>
            <span class="ml-auto font-mono text-[10px] text-fg-faint">loading…</span>
          </Show>
        </div>
        <div class="flex items-center gap-3 font-mono text-[10px] text-fg-faint">
          <span title="Tasks not yet terminal">{board().agg.activeTasks} active</span>
          <Show when={board().agg.blockedTasks > 0}>
            <span class="text-danger" title="Tasks that hit the failure limit">
              {board().agg.blockedTasks} blocked
            </span>
          </Show>
          <button
            type="button"
            onClick={() => setShowSpend((v) => !v)}
            aria-expanded={showSpend()}
            class="ml-auto rounded px-1 text-accent transition hover:bg-bg-hover"
            title={`Fleet cost across every backend (${formatSessionCost(board().agg).title}) — click for the per-backend split`}
          >
            {formatSessionCost(board().agg).text} {showSpend() ? "▾" : "▸"}
          </button>
        </div>
        <Show when={showSpend()}>
          <BackendSpendTable econ={econ()} />
        </Show>
        <div class="flex items-center gap-0.5 pt-0.5" role="group" aria-label="Fleet lens">
          <For each={FLEET_LENSES}>
            {(l) => <LensButton lens={l.id} label={l.label} active={lens()} onPick={setLens} title={l.title} />}
          </For>
        </div>
      </header>

      <Show when={board().error}>
        {(err) => (
          <p class="border-b border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
            {err()}
          </p>
        )}
      </Show>

      <Show
        when={lens() === "lanes"}
        fallback={
          <Show when={lens() === "timeline"} fallback={<MachineRoster machines={board().machines} />}>
            <TimelineView days={timeline()} />
          </Show>
        }
      >
        <Show
          when={lanes().length > 0}
          fallback={
            <p class="px-3 py-4 text-xs text-fg-faint">
              {board().fetchedAt === 0
                ? "Connecting to the board…"
                : "Nothing dispatched yet. Ask the conductor to send or spawn work."}
            </p>
          }
        >
          <For each={lanes()}>{(lane) => <Lane group={lane} />}</For>
        </Show>
      </Show>
    </aside>
  );
};

const MachineRoster: Component<{ machines: readonly MachineWire[] }> = (props) => (
  <Show
    when={props.machines.length > 0}
    fallback={
      <p class="px-3 py-4 text-xs text-fg-faint">
        Standalone daemon — configure federation in config.json to connect satellites.
      </p>
    }
  >
    <div class="divide-y divide-border/60">
      <For each={props.machines}>
        {(m) => {
          const isStale = m.status === "stale";
          const isOffline = m.status === "offline";
          const dotCls = isOffline
            ? "bg-fg-faint/40"
            : isStale
              ? "bg-warn"
              : "bg-success";
          return (
            <div class={`px-3 py-2 text-xs ${isOffline ? "opacity-60" : ""}`}>
              <div class="flex items-center gap-1.5">
                <span class={`inline-block h-2 w-2 rounded-full ${dotCls}`} title={m.status} />
                <span class="font-medium text-fg">{m.label}</span>
                <span class="rounded border border-border bg-bg px-1 font-mono text-[10px] text-fg-faint">
                  {m.role}
                </span>
                <Show when={m.trustLevel}>
                  <span class="font-mono text-[10px] text-fg-faint">{m.trustLevel}</span>
                </Show>
                <span class="ml-auto font-mono text-[10px] text-fg-faint">{m.status}</span>
              </div>
              <div class="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-fg-faint">
                <span>{m.sessionCount ?? 0} session(s)</span>
                <Show when={m.lastSeenAt}>
                  <span>· seen {formatLastSeen(m.lastSeenAt)}</span>
                </Show>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  </Show>
);

const LensButton: Component<{
  lens: FleetLens;
  label: string;
  active: FleetLens;
  title: string;
  onPick: (l: FleetLens) => void;
}> = (props) => (
  <button
    type="button"
    onClick={() => props.onPick(props.lens)}
    aria-pressed={props.active === props.lens}
    title={props.title}
    class={`rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
      props.active === props.lens
        ? "bg-accent/15 text-accent"
        : "text-fg-faint hover:text-fg-muted"
    }`}
  >
    {props.label}
  </button>
);

/**
 * Colour by outcome, reusing the lane vocabulary so a `blocked` row reads the
 * same in both lenses. A `dispatched` row is intentionally quiet: it is the
 * question, not the answer, and colouring every request would leave nothing
 * for the outcomes to stand out against.
 */
const TIMELINE_STYLE: Record<TimelineKind, string> = {
  dispatched: "border-border bg-bg text-fg-muted",
  done: "border-success/40 bg-success/10 text-success",
  blocked: "border-danger/60 bg-danger/15 text-danger",
  failed: "border-danger/40 bg-danger/10 text-danger",
  event: "border-border bg-bg text-fg-faint",
};

/** What was dispatched when, and what came back (§4's retrospection lens). */
export const TimelineView: Component<{ days: TimelineDay[] }> = (props) => (
  <Show
    when={props.days.length > 0}
    fallback={
      <p class="px-3 py-4 text-xs text-fg-faint">
        Nothing has been dispatched yet, so there is no history to replay.
      </p>
    }
  >
    <For each={props.days}>
      {(day) => (
        <section class="flex flex-col">
          <h4 class="px-3 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
            {new Date(day.day).toLocaleDateString(undefined, {
              weekday: "short",
              month: "short",
              day: "numeric",
            })}
          </h4>
          <ul class="flex flex-col">
            <For each={day.entries}>{(e) => <TimelineRow entry={e} />}</For>
          </ul>
        </section>
      )}
    </For>
  </Show>
);

const TimelineRow: Component<{ entry: TimelineEntry }> = (props) => (
  <li class="flex flex-col gap-0.5 border-b border-border/40 px-3 py-1.5 last:border-b-0">
    <div class="flex items-center gap-2 font-mono text-[10px]">
      <span class="shrink-0 tabular-nums text-fg-faint">
        {new Date(props.entry.at).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </span>
      <span
        class={`shrink-0 rounded border px-1 uppercase tracking-wider ${TIMELINE_STYLE[props.entry.kind]}`}
      >
        {props.entry.kind}
      </span>
      <span class="min-w-0 flex-1 truncate text-fg">{props.entry.label}</span>
      {/* The task id is how a row is correlated by eye with fleet_tasks and
          with an event whose task has aged off the board. */}
      <span class="shrink-0 text-fg-faint" title={props.entry.taskId}>
        {props.entry.taskId.slice(0, 8)}
      </span>
    </div>
    <Show when={props.entry.detail}>
      {(d) => (
        <p class="line-clamp-2 pl-1 text-[11px] leading-snug text-fg-muted">{d()}</p>
      )}
    </Show>
  </li>
);

/**
 * Per-backend spend — the metaharness view no single-vendor tool needs (§7).
 *
 * The daemon's own `agg.totalCostUsd` stays the headline number rather than a
 * sum of these rows: it counts tasks that may have aged off this capped board,
 * so a locally derived total would drift low on a long-lived fleet. This table
 * answers a different question — how the spend SPLITS — and says so by showing
 * its own total separately when the two differ.
 */
const BackendSpendTable: Component<{ econ: FleetEconomics }> = (props) => (
  <Show
    when={props.econ.byBackend.length > 0}
    fallback={<p class="pt-1 font-mono text-[10px] text-fg-faint">No sessions on the board yet.</p>}
  >
    <ul class="flex flex-col gap-0.5 pt-1">
      <For each={props.econ.byBackend}>
        {(b) => (
          <li class="flex items-center gap-2 font-mono text-[10px]">
            <span class="w-20 shrink-0 truncate text-fg-muted" title={b.providerId}>
              {providerLabel(b.providerId)}
            </span>
            {/* A share bar, not a percentage: the question is "which backend is
                most of the bill", and a bar answers it without arithmetic. */}
            <span class="h-1 flex-1 overflow-hidden rounded bg-bg">
              <span
                class="block h-full bg-accent/60"
                style={{ width: `${Math.round(costShare(props.econ, b) * 100)}%` }}
              />
            </span>
            <span class="shrink-0 text-fg-faint" title={`${b.sessions} session(s), ${b.active} working`}>
              {b.active}/{b.sessions}
            </span>
            <span
              class="w-14 shrink-0 text-right text-accent"
              title={`${formatTokens(b.inputTokens)} in · ${formatTokens(b.outputTokens)} out`}
            >
              {formatSessionCost({ totalCostUsd: b.costUsd, costEstimated: b.costEstimated, costUnknownTurns: b.costUnknownTurns }).text}
            </span>
          </li>
        )}
      </For>
    </ul>
  </Show>
);

const Lane: Component<{ group: FleetLaneGroup }> = (props) => (
  <section class="flex flex-col">
    <h4
      class="px-3 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wider text-fg-muted"
      aria-label={`${props.group.label}, ${props.group.nodes.length} item(s)`}
    >
      {props.group.label}
      <span class="ml-1 font-mono text-fg-faint">{props.group.nodes.length}</span>
    </h4>
    <ul class="flex flex-col">
      <For each={props.group.nodes}>{(node) => <NodeRow node={node} />}</For>
    </ul>
  </section>
);

const NodeRow: Component<{ node: FleetNode }> = (props) => {
  const style = () => STATE_STYLE[props.node.state];
  // A task with no session yet (a queued spawn) has nowhere to drill into, so
  // it renders as a plain row rather than a button that would do nothing.
  const target = () => props.node.session;
  const label = () =>
    props.node.session?.name ?? `${props.node.task.kind} ${props.node.task.id.slice(0, 8)}`;

  const body = (
    <>
      <div class="flex items-center gap-2">
        <span
          class={`shrink-0 rounded border px-1 font-mono text-[10px] uppercase tracking-wider ${style().cls}`}
          title={style().title}
        >
          {props.node.state}
        </span>
        <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-fg">{label()}</span>
        <span
          class="shrink-0 font-mono text-[10px] text-fg-faint"
          title={`${props.node.task.kind} · ${props.node.task.shape}`}
        >
          {props.node.task.shape}
        </span>
      </div>
      {/* The digest is why "Ready to review" is a lane — clamped, because the
          rail is a board, not a reader. */}
      <Show when={props.node.task.resultDigest}>
        {(d) => (
          <p class="line-clamp-2 pl-1 text-[11px] leading-snug text-fg-muted">{d()}</p>
        )}
      </Show>
      <Show when={props.node.task.error}>
        {(e) => <p class="line-clamp-2 pl-1 text-[11px] leading-snug text-danger">{e()}</p>}
      </Show>
      <Show when={props.node.task.attempts > 0 && props.node.state !== "done"}>
        <p class="pl-1 font-mono text-[10px] text-fg-faint">
          attempt {props.node.task.attempts + 1}
        </p>
      </Show>
    </>
  );

  return (
    <li class="border-b border-border/40 last:border-b-0">
      <Show
        when={target()}
        fallback={<div class="flex flex-col gap-1 px-3 py-2">{body}</div>}
      >
        {(s) => (
          <button
            type="button"
            onClick={() => focusSession(s().id)}
            title={`Open ${s().name} — take over from the conductor`}
            class="flex w-full flex-col gap-1 px-3 py-2 text-left transition hover:bg-bg-hover"
          >
            {body}
          </button>
        )}
      </Show>
    </li>
  );
};

export default FleetRail;
