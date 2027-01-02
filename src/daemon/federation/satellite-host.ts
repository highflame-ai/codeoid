/**
 * SatelliteHost: what a satellite daemon answers its hub with.
 *
 * `FederationSatellite` owns the link; this owns what the link reaches: the
 * daemon's sessions, memory and dispatch queue, through the narrow
 * `SatelliteHostDeps` the SessionManager implements. Every answer is for one
 * tenant, the link token's own (`deps.tenant()`): a session, episode or task
 * of any other tenant on this machine is never listed, recalled, interrupted
 * or run, and a closed workstream's sessions and text never leave it.
 *
 * A hub's assignment is not run here directly. It is queued on this daemon's
 * own dispatcher as a task carrying the hub's task id and claim generation
 * (`originTaskId`), so it runs exactly as a local dispatch does: its workdir,
 * backend and workstream judged at claim, as an unattended worker that needs
 * an enforced sandbox, under the worker cap and tool budget, retried and
 * resumed after a restart as any task of this daemon's is. This class watches
 * the row and reports how it ended.
 */

import type { DispatchTaskRow } from "../store.js";
import type { DispatchInput, DispatchResult, FederationSatellite, SatelliteCallbacks } from "./satellite.js";
import { FEDERATION_LIMITS, type FederationTenant, type FleetSessionView, type MachineMapWorkspace, type RemoteRecallHit } from "./types.js";

/** One recalled episode, as the memory engine returns it (the fields the link carries). */
export interface SatelliteRecallHit {
  score: number;
  episode: {
    id: string;
    sessionId: string;
    workspaceId: string;
    kind: string;
    toolName?: string;
    summary: string;
    createdAt: number;
    workstreamId?: string;
  };
}

export interface SatelliteHostDeps {
  /** The link's tenant: its token's. Null until the first token has been had. */
  tenant(): FederationTenant | null;
  /** This daemon's sessions of one tenant, as the fleet sees them (no machine fields). */
  listSessions(tenant: FederationTenant): FleetSessionView[];
  /** Whether a session's (or a workstream's) text is withheld from the fleet: a closed workstream's. */
  textWithheld(ref: { sessionId?: string; workstream?: string }): boolean;
  /** Tenant-scoped recall over this daemon's memory; absent when memory is off. */
  recall?(q: { query: string; tenant: FederationTenant; limit: number }): Promise<SatelliteRecallHit[]>;
  /** Whether the dispatcher runs here (`dispatch.enabled`). */
  dispatchEnabled: boolean;
  /**
   * Why an assignment can't run here, or null: the same checks its claim will
   * make (workdir, backend, workstream, an enforced sandbox for an unattended
   * worker), made now so the hub hears a refusal at once.
   */
  admissionProblem(input: DispatchInput, tenant: FederationTenant): Promise<string | null>;
  /** Queue the assignment on this daemon's dispatcher. Returns the local task id. */
  enqueue(input: DispatchInput, tenant: FederationTenant): string;
  getTask(localTaskId: string): DispatchTaskRow | null;
  /** Hub tasks this daemon ran whose final report the hub hasn't acknowledged. */
  unreportedTasks(): DispatchTaskRow[];
  markReported(originTaskId: string, originGeneration: number): void;
  /** Interrupt a session of the tenant's. A session of another tenant, or none, is ignored. */
  interrupt(sessionId: string, tenant: FederationTenant): Promise<void>;
  /** A workdir's branch and whether it has uncommitted changes; null outside a repository. */
  probeGit(workdir: string): Promise<{ branch: string; dirty: boolean } | null>;
  audit(action: string, detail: string): void;
}

const TERMINAL: ReadonlySet<string> = new Set(["done", "failed", "blocked"]);
const RUNNING: ReadonlySet<string> = new Set(["thinking", "tool_running", "waiting_approval"]);
/** A row that finishes without a board change is still seen within this. */
const POLL_MS = 2_000;
/** State pushes are coalesced: a burst of status changes is one frame. */
const PUSH_DEBOUNCE_MS = 250;
/** The session list is compared this often, for changes no status transition announces (made, removed, renamed). */
const SYNC_MS = 5_000;

interface Pending {
  localTaskId: string;
  generation: number;
  resolve(result: DispatchResult): void;
  onStarted?: (workerSessionId: string) => void;
  startedAs?: string;
}

/** How a finished local row reads to the hub. */
export function resultOfTask(row: DispatchTaskRow): DispatchResult {
  const worker = row.workerSessionId ? { workerSessionId: row.workerSessionId } : {};
  if (row.status === "done") return { status: "done", ...worker, ...(row.resultDigest ? { resultDigest: row.resultDigest } : {}) };
  // This daemon's dispatcher already retried what a retry could fix (a worker
  // error, a restart: `dispatch.failureLimit`), continuing the same worker. What
  // it gave up on is never run again by the hub (a second run of work that
  // edits files, on top of the first's): it is blocked there, for its owner.
  return { status: "blocked", ...worker, error: row.error ?? "the worker's turn ended in error" };
}

function signatureOf(sessions: FleetSessionView[]): string {
  return JSON.stringify(sessions.map((s) => [s.id, s.name, s.status, s.workdir, s.model ?? "", s.attachedClients]));
}

export class SatelliteHost {
  readonly #deps: SatelliteHostDeps;
  #satellite?: FederationSatellite;
  /** Hub task id → the local row running it. */
  #pending = new Map<string, Pending>();
  #poll?: ReturnType<typeof setInterval>;
  #push?: ReturnType<typeof setTimeout>;
  #sync?: ReturnType<typeof setInterval>;
  /** The session list as the link last sent it (recorded where the link reads it: `listLocalSessions`). */
  #pushed = "";
  #stopped = false;
  #restored = false;

  constructor(deps: SatelliteHostDeps) {
    this.#deps = deps;
  }

  /**
   * Bind the link, handing it the work that outlived a restart: hub tasks
   * still running here, and finished ones whose report was never acknowledged.
   * Call before `satellite.start()`.
   */
  attach(satellite: FederationSatellite): void {
    this.#satellite = satellite;
    this.restore();
    this.#sync = setInterval(() => {
      // Compared with the list as the link last sent it (its own push at hello.ack included).
      if (satellite.isConnected && signatureOf(this.#shown()) !== this.#pushed) satellite.pushState();
    }, SYNC_MS);
    this.#sync.unref?.();
  }

  /**
   * Hand the link what outlived a restart, once the link's tenant is known
   * (its first token): only that tenant's rows. A daemon joined since to
   * another tenant's hub reports nothing of the old one's.
   */
  restore(): void {
    const satellite = this.#satellite;
    const tenant = this.#deps.tenant();
    if (this.#restored || !satellite || !tenant) return;
    this.#restored = true;
    for (const row of this.#deps.unreportedTasks()) {
      if (row.accountId !== tenant.accountId || row.projectId !== tenant.projectId) continue;
      if (!row.originTaskId || row.originGeneration === null) continue;
      const ref = { taskId: row.originTaskId, generation: row.originGeneration };
      if (TERMINAL.has(row.status)) {
        satellite.adoptReport(ref, resultOfTask(row));
        continue;
      }
      const done = new Promise<DispatchResult>((resolve) => {
        this.#pending.set(row.originTaskId!, { localTaskId: row.id, generation: row.originGeneration!, resolve, ...(row.workerSessionId ? { startedAs: row.workerSessionId } : {}) });
      });
      satellite.adoptRunning({ ...ref, ...(row.workerSessionId ? { workerSessionId: row.workerSessionId } : {}) }, done);
    }
    this.#watch();
  }

  /** The link tenant's sessions the hub may see: a closed workstream's never leave this machine. */
  #shown(): FleetSessionView[] {
    const deps = this.#deps;
    const tenant = deps.tenant();
    if (!tenant) return [];
    return deps
      .listSessions(tenant)
      .filter((s) => !deps.textWithheld({ sessionId: s.id, ...(s.workstream ? { workstream: s.workstream } : {}) }))
      .slice(0, FEDERATION_LIMITS.SESSIONS);
  }

  #pushNow(): void {
    this.#satellite?.pushState();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#poll) clearInterval(this.#poll);
    if (this.#push) clearTimeout(this.#push);
    if (this.#sync) clearInterval(this.#sync);
    this.#sync = undefined;
    this.#poll = undefined;
    this.#push = undefined;
  }

  /** A session was made, removed or changed status: the hub's mirror follows (coalesced). */
  sessionsChanged(): void {
    if (this.#stopped || this.#push) return;
    this.#push = setTimeout(() => {
      this.#push = undefined;
      this.#pushNow();
    }, PUSH_DEBOUNCE_MS);
    this.#push.unref?.();
  }

  /** The dispatch board moved: a watched row may have started its worker, or finished. */
  boardChanged(): void {
    for (const [originTaskId, p] of this.#pending) {
      const row = this.#deps.getTask(p.localTaskId);
      if (!row) {
        this.#pending.delete(originTaskId);
        p.resolve({ status: "failed", error: "the task's record is gone on the satellite" });
        continue;
      }
      if (row.workerSessionId && p.startedAs !== row.workerSessionId) {
        p.startedAs = row.workerSessionId;
        p.onStarted?.(row.workerSessionId);
      }
      if (TERMINAL.has(row.status)) {
        this.#pending.delete(originTaskId);
        p.resolve(resultOfTask(row));
      }
    }
    if (this.#pending.size === 0 && this.#poll) {
      clearInterval(this.#poll);
      this.#poll = undefined;
    }
  }

  #watch(): void {
    if (this.#poll || this.#pending.size === 0 || this.#stopped) return;
    this.#poll = setInterval(() => this.boardChanged(), POLL_MS);
    this.#poll.unref?.();
  }

  /** What `FederationSatellite` is constructed with. */
  get callbacks(): SatelliteCallbacks {
    const deps = this.#deps;
    return {
      // Read by the link only to send it (`pushState`): what it returns is what the hub now has.
      listLocalSessions: () => {
        const sessions = this.#shown();
        this.#pushed = signatureOf(sessions);
        return sessions;
      },
      getActiveWorkerIds: () => {
        const tenant = deps.tenant();
        if (!tenant) return [];
        // From what the hub may see: a closed workstream's worker isn't named to it.
        return this.#shown()
          .filter((s) => s.role === "worker")
          .map((s) => s.id)
          .slice(0, FEDERATION_LIMITS.WORKERS);
      },
      replicable: (ref) => {
        const tenant = deps.tenant();
        if (!tenant) return false;
        return deps.listSessions(tenant).some((s) => s.id === ref.sessionId) && !deps.textWithheld({ sessionId: ref.sessionId });
      },
      recallLocal: async (opts) => {
        const tenant = deps.tenant();
        if (!tenant || !deps.recall) return [];
        const limit = Math.min(opts.limit, FEDERATION_LIMITS.HITS);
        // Asked for more than returned: the filters below drop some.
        const hits = await deps.recall({ query: opts.query, tenant, limit: limit * 3 });
        const out: RemoteRecallHit[] = [];
        for (const h of hits) {
          const e = h.episode;
          if (opts.workstream && e.workstreamId !== opts.workstream) continue;
          if (opts.workspaceId && e.workspaceId !== opts.workspaceId) continue;
          // Dropped, never counted: a closed workstream's text stays on this machine.
          if (deps.textWithheld({ sessionId: e.sessionId, ...(e.workstreamId ? { workstream: e.workstreamId } : {}) })) continue;
          out.push({
            episodeId: e.id.slice(0, FEDERATION_LIMITS.ID),
            sessionId: e.sessionId.slice(0, FEDERATION_LIMITS.ID),
            workspaceId: e.workspaceId.slice(0, FEDERATION_LIMITS.SHORT),
            machineId: "", // the link stamps its own
            ...(e.workstreamId ? { workstreamId: e.workstreamId.slice(0, 64) } : {}),
            summary: e.summary.slice(0, FEDERATION_LIMITS.TEXT),
            kind: String(e.kind).slice(0, 64),
            ...(e.toolName ? { toolName: e.toolName.slice(0, FEDERATION_LIMITS.SHORT) } : {}),
            score: Number.isFinite(h.score) ? h.score : 0,
            createdAt: e.createdAt,
          });
          if (out.length >= limit) break;
        }
        return out;
      },
      admitDispatch: async (input) => {
        const tenant = deps.tenant();
        if (!tenant) return { ok: false, error: "the satellite has no tenant yet" };
        if (!deps.dispatchEnabled) return { ok: false, error: "dispatch is disabled on this machine (dispatch.enabled)" };
        const problem = await deps.admissionProblem(input, tenant);
        if (problem) {
          deps.audit("federation.dispatch_refused", `task=${input.taskId} by=${input.createdBy} reason=${problem.slice(0, 200)}`);
          return { ok: false, error: problem };
        }
        return { ok: true };
      },
      executeDispatch: (input, hooks) => {
        const tenant = deps.tenant();
        if (!tenant) return Promise.resolve({ status: "failed", error: "the satellite has no tenant yet" });
        const localTaskId = deps.enqueue(input, tenant);
        deps.audit("federation.dispatch_accepted", `task=${input.taskId} generation=${input.generation} local=${localTaskId} kind=${input.kind} by=${input.createdBy}`);
        return new Promise<DispatchResult>((resolve) => {
          this.#pending.set(input.taskId, { localTaskId, generation: input.generation, resolve, onStarted: hooks.onStarted });
          this.#watch();
        });
      },
      onReportAcked: (taskId, generation) => deps.markReported(taskId, generation),
      interruptSession: async (sessionId) => {
        const tenant = deps.tenant();
        if (!tenant) return;
        deps.audit("federation.interrupt", `session=${sessionId}`);
        await deps.interrupt(sessionId, tenant);
      },
      buildMachineMap: async () => {
        const tenant = deps.tenant();
        const all = tenant ? deps.listSessions(tenant) : [];
        const sessions = this.#shown();
        const byWorkdir = new Map<string, FleetSessionView[]>();
        for (const s of sessions) byWorkdir.set(s.workdir, [...(byWorkdir.get(s.workdir) ?? []), s]);
        const workspaces: MachineMapWorkspace[] = await Promise.all(
          [...byWorkdir.entries()].slice(0, FEDERATION_LIMITS.WORKSPACES).map(async ([workdir, group]) => {
            const git = await deps.probeGit(workdir).catch(() => null);
            const workstream = group.find((s) => s.workstream)?.workstream;
            return {
              workspaceId: group[0]!.workspaceId.slice(0, FEDERATION_LIMITS.SHORT),
              gitAlias: workdir.split("/").filter(Boolean).slice(-2).join("/").slice(-FEDERATION_LIMITS.SHORT),
              ...(git ? { branch: git.branch.slice(0, FEDERATION_LIMITS.SHORT), dirty: git.dirty } : {}),
              sessionCount: group.length,
              runningCount: group.filter((s) => RUNNING.has(s.status)).length,
              ...(workstream ? { workstream: workstream.slice(0, 64) } : {}),
            };
          }),
        );
        return {
          workspaces,
          // Counted whole: how busy the machine is says nothing of a closed workstream's text.
          activeSessions: all.length,
          runningSessions: all.filter((s) => RUNNING.has(s.status)).length,
        };
      },
    };
  }
}
