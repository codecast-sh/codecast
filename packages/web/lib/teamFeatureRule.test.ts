// The per-team feature rule out of a teams list (lib/teamFeatureRule). Run: bun test lib/teamFeatureRule.test.ts
import { describe, expect, test } from "bun:test";
import { anyWorkspaceFeature, workspaceKeyHasFeatureIn } from "./teamFeatureRule";

const on = { _id: "t1", features: { session_recap: true } };
const off = { _id: "t2", features: {} };
const regulated = { _id: "t3", features: { session_recap: true, priorities: true }, policy: { regulated_data: true } };

describe("workspaceKeyHasFeatureIn", () => {
  test("a team answers for itself, personal borrows, and no known workspace is off", () => {
    expect(workspaceKeyHasFeatureIn([on, off], "team:t1", "session_recap")).toBe(true);
    expect(workspaceKeyHasFeatureIn([on, off], "team:t2", "session_recap")).toBe(false);
    expect(workspaceKeyHasFeatureIn([on, off], "user:u1", "session_recap")).toBe(true);
    expect(workspaceKeyHasFeatureIn([off], "user:u1", "session_recap")).toBe(false);
    expect(workspaceKeyHasFeatureIn([on, off], null, "session_recap")).toBe(false);
  });
});

describe("anyWorkspaceFeature", () => {
  test("on while one team has it, but not through a regulated team whose vendor has no BAA", () => {
    expect(anyWorkspaceFeature([off, on], "session_recap")).toBe(true);
    expect(anyWorkspaceFeature([off], "session_recap")).toBe(false);
    expect(anyWorkspaceFeature(undefined, "session_recap")).toBe(false);
    expect(anyWorkspaceFeature([regulated], "session_recap")).toBe(false);
    expect(anyWorkspaceFeature([regulated], "priorities")).toBe(true);
  });
});
