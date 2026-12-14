import { expect, test } from "bun:test";
import { teamDeleteFallback } from "../teamDeleteFallback";

// Convex-shaped ids: the rule skips optimistic stub rows that have none yet.
const A = "k97a0s37th6hkqsgfxwhy57qwh8kpbh3";
const B = "k972nk7bg6aqjqfp3193w2gwdh8kpwd9";
const C = "k9700000000000000000000000000000";

test("the workspace moves to the oldest remaining team, never the one deleted", () => {
  const teams = [{ _id: B, name: "Newer", joined_at: 20 }, { _id: A, name: "Older", joined_at: 10 }, { _id: C, name: "Gone", joined_at: 1 }];
  expect(teamDeleteFallback(teams, C)?.name).toBe("Older");
});

test("no other team, or only a stub still being created, means Personal", () => {
  expect(teamDeleteFallback([{ _id: A, joined_at: 1 }], A)).toBeUndefined();
  expect(teamDeleteFallback([{ _id: A, joined_at: 1 }, { _id: "optimistic-team-1", joined_at: 0 }], A)).toBeUndefined();
  expect(teamDeleteFallback(undefined, A)).toBeUndefined();
});
