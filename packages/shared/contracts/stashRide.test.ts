// ct-112909: a child taken down by its lead's stash rides it (inbox_stash_ride).
import { describe, expect, test } from "bun:test";
import { stashedAtOf, stashRideLeadIdOf, wakeHideFields } from "./inboxProjection";

const rider = { parent_conversation_id: "lead", owners_model: true, inbox_stash_ride: 500 } as any;

describe("stash ride", () => {
  test("a rider is stashed only while its lead holds that stash", () => {
    expect(stashRideLeadIdOf(rider)).toBe("lead");
    expect(stashedAtOf(rider, { inbox_stashed_at: 500 })).toBe(500);
    expect(stashedAtOf(rider, { inbox_stashed_at: 900 })).toBeNull();
    expect(stashedAtOf(rider, null)).toBeNull();
    expect(stashedAtOf({ ...rider, inbox_stashed_at: 77 }, null)).toBe(77);
  });

  test("a person's send ends the ride; a machine wake keeps it, as it keeps a hidden stash", () => {
    expect(wakeHideFields(rider, { machine: false })).toEqual({ inbox_stash_ride: undefined });
    expect("inbox_stash_ride" in wakeHideFields(rider, { machine: false })).toBe(true);
    expect(wakeHideFields(rider, { machine: true })).toEqual({});
  });
});
