import { beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { useInboxStore } from "../store/inboxStore";
import { putBackCreatedProfile } from "./launchProfileRefusal";

// A parked create's profile that was picked after the create went out reaches the
// server only through the launch reconcile. When the server refuses it (a daemon
// that cannot follow a profile change), the row and the pill must say what the
// session will run on: what the create carried, not the refused pick.

const ID = "jx70000000000000000000000refusal";
// The reconcile that was refused: it painted claude-go with the provider model glm-5.4.
const SENT = { claude_profile: "claude-go", model: "glm-5.4" };
const seed = (row: Record<string, unknown>) => useInboxStore.setState({
  sessions: { [ID]: { _id: ID, session_id: ID, agent_type: "claude_code", message_count: 0, ...row } as any },
  conversations: {},
} as any);

describe("putBackCreatedProfile", () => {
  beforeEach(() => seed({}));

  it("clears a profile the refused reconcile tried to add to a create that carried none", () => {
    seed({ claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    putBackCreatedProfile(ID, { agent_type: "claude_code", model: "opus" } as any, SENT);
    const row: any = useInboxStore.getState().sessions[ID];
    expect(row.claude_profile).toBeUndefined();
    expect(row.model).toBe("opus");
  });

  it("puts back the profile the create did carry when the reconcile tried to change it", () => {
    seed({ claude_profile: "claude-two", claude_profile_model: "m2", model: "m2" });
    putBackCreatedProfile(ID, { agent_type: "claude_code", claude_profile: "claude-go", model: "glm-5.4" } as any, { claude_profile: "claude-two", model: "m2" });
    expect(useInboxStore.getState().sessions[ID]).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
  });

  it("leaves a pick made on the row while the reconcile was in flight", () => {
    seed({ claude_profile: "claude-other", claude_profile_model: "m-o", model: "m-o" });
    putBackCreatedProfile(ID, { agent_type: "claude_code", model: "opus" } as any, SENT);
    expect(useInboxStore.getState().sessions[ID]).toMatchObject({ claude_profile: "claude-other", claude_profile_model: "m-o" });
  });

  it("does nothing when the reconcile named no profile", () => {
    seed({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    putBackCreatedProfile(ID, { agent_type: "claude_code", model: "opus" } as any, { model: "opus" });
    expect(useInboxStore.getState().sessions[ID]).toMatchObject({ claude_profile: "claude-go" });
  });

  it("does nothing without the create's snapshot", () => {
    seed({ claude_profile: "claude-go" });
    putBackCreatedProfile(ID, undefined, SENT);
    expect(useInboxStore.getState().sessions[ID]).toMatchObject({ claude_profile: "claude-go" });
  });

  it("is what a refused parked reconcile calls, from the row the create left", () => {
    const src = readFileSync(new URL("../store/inboxStore.ts", import.meta.url), "utf8");
    const block = src.slice(src.indexOf("function scheduleResolvedSessionContinuations("), src.indexOf("Generic action() edits made while the row"));
    expect(block).toContain("if (isRefusedDispatchError(error)) putBackCreatedProfile(convexId");
    expect(src).toContain("scheduleResolvedSessionContinuations(convexId, launchReconfigure, stub)");
    expect(src).toContain("scheduleResolvedSessionContinuations(match._id, launchReconfigure, old)");
  });
});
