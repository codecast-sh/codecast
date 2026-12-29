import { expect, test } from "bun:test";
import { heartbeatStringList, heartbeatUpdateStatus } from "./heartbeatFields";

test("a list keeps its strings up to the limit, and no list stays unknown", () => {
  expect(heartbeatStringList(["claude", "", 7, null, "codex", "gemini"], 2)).toEqual(["claude", "codex"]);
  expect(heartbeatStringList([], 2)).toEqual([]);
  expect(heartbeatStringList(undefined, 2)).toBeUndefined();
  expect(heartbeatStringList("claude", 2)).toBeUndefined();
});

test("an update status is kept only while installing or failed, with a bounded error", () => {
  expect(heartbeatUpdateStatus({ state: "failed", error: "x".repeat(600), at: 5 })).toEqual({ state: "failed", error: "x".repeat(500), at: 5 });
  expect(heartbeatUpdateStatus({ state: "installing", error: 3, at: "now" })).toEqual({ state: "installing", error: undefined, at: undefined });
  for (const odd of [undefined, null, "failed", { state: "done" }]) expect(heartbeatUpdateStatus(odd)).toBeUndefined();
});
