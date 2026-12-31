/**
 * Hybrid Logical Clock (HLC) — docs/federation-design.md §16.3.
 *
 * Constant-space causality-preserving timestamps that stay close to wall-clock
 * time so bi-temporal ("last Tuesday") queries keep working against the
 * physical component, while surviving clock skew across federated machines.
 *
 * String representation is fixed-width in wallMs and logical counter so
 * SQLite lexicographical `ORDER BY hlc` matches `compareHlc(a, b)`!
 *   Format: `<15-digit-wallMs>-<6-digit-hex-logical>-<nodeId>`
 */

export interface HlcTimestamp {
  wallMs: number;
  logical: number;
  nodeId: string;
}

const WALL_PAD = 15;
const LOGICAL_PAD = 6;
/** The largest logical counter that keeps its fixed width (6 hex digits). */
const LOGICAL_MAX = 0xffffff;
/** The largest wall time that keeps its fixed width (15 digits). */
const WALL_MAX = 999_999_999_999_999;
/**
 * How far ahead of local physical time a remote timestamp may be and still be
 * merged. A peer further ahead (a bad clock, or a hostile frame) would drag
 * this clock forward for good; its time is ignored and the merge treated as a
 * local event.
 */
export const HLC_MAX_DRIFT_MS = 60_000;
const HLC_PATTERN = /^(\d{15})-([0-9a-f]{6})-(.+)$/;

export function formatHlc(ts: HlcTimestamp): string {
  const w = Math.max(0, Math.floor(ts.wallMs)).toString().padStart(WALL_PAD, "0");
  const l = Math.max(0, Math.floor(ts.logical)).toString(16).padStart(LOGICAL_PAD, "0");
  return `${w}-${l}-${ts.nodeId}`;
}

/** Strict: only the fixed-width form `formatHlc` writes (so string order is clock order). */
export function parseHlc(raw: string): HlcTimestamp | null {
  const m = HLC_PATTERN.exec(raw);
  if (!m) return null;
  return { wallMs: Number(m[1]), logical: Number.parseInt(m[2]!, 16), nodeId: m[3]! };
}

export function compareHlc(a: string | HlcTimestamp, b: string | HlcTimestamp): number {
  const pa = typeof a === "string" ? parseHlc(a) : a;
  const pb = typeof b === "string" ? parseHlc(b) : b;
  if (!pa || !pb) {
    const sa = typeof a === "string" ? a : formatHlc(a);
    const sb = typeof b === "string" ? b : formatHlc(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  if (pa.wallMs !== pb.wallMs) return pa.wallMs < pb.wallMs ? -1 : 1;
  if (pa.logical !== pb.logical) return pa.logical < pb.logical ? -1 : 1;
  return pa.nodeId < pb.nodeId ? -1 : pa.nodeId > pb.nodeId ? 1 : 0;
}

export class HlcClock {
  #nodeId: string;
  #wallMs = 0;
  #logical = 0;
  #nowFn: () => number;

  constructor(nodeId: string, nowFn: () => number = () => Date.now()) {
    this.#nodeId = nodeId;
    this.#nowFn = nowFn;
  }

  get nodeId(): string {
    return this.#nodeId;
  }

  /** Advance the clock for a local event and return the formatted HLC string. */
  now(): string {
    const phys = Math.min(WALL_MAX, Math.max(0, Math.floor(this.#nowFn())));
    if (phys > this.#wallMs) {
      this.#wallMs = phys;
      this.#logical = 0;
    } else {
      this.#bumpLogical(this.#logical + 1);
    }
    return formatHlc({
      wallMs: this.#wallMs,
      logical: this.#logical,
      nodeId: this.#nodeId,
    });
  }

  /**
   * Merge a remote HLC timestamp into this clock on message receipt,
   * guaranteeing causal monotonicity (`result > remote` and `result > prev`).
   */
  receive(remoteRaw: string | HlcTimestamp): string {
    const remote = typeof remoteRaw === "string" ? parseHlc(remoteRaw) : remoteRaw;
    if (!remote) return this.now();

    const phys = Math.min(WALL_MAX, Math.max(0, Math.floor(this.#nowFn())));
    // A remote time too far ahead is not merged: it would pin this clock there.
    if (!Number.isFinite(remote.wallMs) || remote.wallMs > phys + HLC_MAX_DRIFT_MS) return this.now();
    const prevWall = this.#wallMs;
    const prevLogical = this.#logical;

    const nextWall = Math.max(prevWall, remote.wallMs, phys);
    let nextLogical = 0;

    if (nextWall === prevWall && nextWall === remote.wallMs) {
      nextLogical = Math.max(prevLogical, remote.logical) + 1;
    } else if (nextWall === prevWall) {
      nextLogical = prevLogical + 1;
    } else if (nextWall === remote.wallMs) {
      nextLogical = remote.logical + 1;
    } else {
      nextLogical = 0;
    }

    this.#wallMs = nextWall;
    this.#bumpLogical(nextLogical);
    return formatHlc({
      wallMs: this.#wallMs,
      logical: this.#logical,
      nodeId: this.#nodeId,
    });
  }

  /** Set the logical counter, carrying into the wall time past its fixed width. */
  #bumpLogical(next: number): void {
    if (next > LOGICAL_MAX) {
      this.#wallMs += 1;
      this.#logical = 0;
    } else {
      this.#logical = next;
    }
  }

  /** Current wall-ms component (useful for "last Tuesday" bi-temporal queries). */
  currentWallMs(): number {
    return this.#wallMs;
  }
}
