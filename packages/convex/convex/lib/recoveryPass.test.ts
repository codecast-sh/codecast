import { describe, expect, test } from "bun:test";
import { wakeRank } from "../ccAccountsShared";
import { LATE_MS } from "./optionalWork";
import { wakePace } from "./recoveryPass";

describe("the pace of waking stopped sessions (ct-120879)", () => {
  test("follows how late scheduled jobs start, and never stops altogether", () => {
    for (const lag of [null, 0, 80_000, LATE_MS]) expect(wakePace(lag)).toEqual({ batch: 3, spacing: 20_000 });
    for (const lag of [LATE_MS + 1, 26 * 60_000]) expect(wakePace(lag)).toEqual({ batch: 1, spacing: 120_000 });
  });

  test("a session a person waits for goes before the rest, one nobody watches after them", () => {
    expect(wakeRank({ last_turn_origin: "person" })).toBe(0);
    expect(wakeRank({ last_turn_origin: "machine" })).toBe(1);
    expect(wakeRank({})).toBe(1);
    // Sent off to work by itself: its person asked not to follow it.
    expect(wakeRank({ last_turn_origin: "person", fire_and_forget: true })).toBe(1);
    expect(wakeRank({ last_turn_origin: "person", is_subagent: true })).toBe(2);
    expect(wakeRank({ unattended: true })).toBe(2);
  });
});
