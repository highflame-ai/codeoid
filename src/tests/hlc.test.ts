import { describe, expect, it } from "bun:test";
import { HlcClock, compareHlc, formatHlc, parseHlc } from "../daemon/hlc.js";

describe("HlcClock", () => {
  it("produces monotonically increasing timestamps even when physical clock stalls or regresses", () => {
    let time = 1_700_000_000_000;
    const clock = new HlcClock("desktop", () => time);

    const t1 = clock.now();
    const t2 = clock.now(); // same physical ms
    time -= 5000; // clock regresses
    const t3 = clock.now();
    time += 10_000; // clock jumps ahead
    const t4 = clock.now();

    expect(compareHlc(t1, t2)).toBe(-1);
    expect(compareHlc(t2, t3)).toBe(-1);
    expect(compareHlc(t3, t4)).toBe(-1);

    // String lexicographical ordering matches compareHlc
    expect(t1 < t2).toBe(true);
    expect(t2 < t3).toBe(true);
    expect(t3 < t4).toBe(true);

    const p4 = parseHlc(t4);
    expect(p4?.logical).toBe(0);
    expect(p4?.nodeId).toBe("desktop");
  });

  it("preserves causality on receive under clock skew", () => {
    const localTime = 1_700_000_000_000;
    const remoteTime = localTime + 60_000; // remote is 60s ahead

    const local = new HlcClock("hub", () => localTime);
    const remote = new HlcClock("laptop", () => remoteTime);

    const r1 = remote.now();
    const r2 = remote.now();
    const lAfter = local.receive(r2);

    expect(compareHlc(r1, r2)).toBe(-1);
    expect(compareHlc(r2, lAfter)).toBe(-1);
    expect(parseHlc(lAfter)?.wallMs).toBe(remoteTime);
    expect(parseHlc(lAfter)?.logical).toBe(2);
  });

  it("formats and parses round-trip", () => {
    const s = formatHlc({ wallMs: 1735613216000, logical: 42, nodeId: "hetzner-1" });
    expect(parseHlc(s)).toEqual({ wallMs: 1735613216000, logical: 42, nodeId: "hetzner-1" });
  });
});
