import { describe, expect, it, beforeEach } from "bun:test";
import { DispatchNotWiredError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { snapshotClaudeProfile } from "./claudeProfilePick";
import { rollBackRefusedProjectSwitch } from "./projectSwitchRollback";

// A project switch to a machine without the session's profile drops the
// profile at once. Only a refusal puts the row back: a failure left queued
// replays the switch, and a restore queued behind it would give the profile
// back to a session that no longer has a machine for it.

const ID = "jx70000000000000000000000switch";
const IDS = { convexId: ID, id: ID };
const STUB = "stub-switch";
const SPLIT = { convexId: ID, id: STUB };
const NEW_PATH = "/other/place";
const OLD_PATH = "/home/me/app";

const row = () => useInboxStore.getState().sessions[ID] as any;
const PATHS = { prev: OLD_PATH, shown: NEW_PATH };

/** The row as handleSwitch leaves it: the new path painted, the profile dropped. */
function paintSwitch() {
  useInboxStore.setState({
    sessions: { [ID]: { _id: ID, session_id: ID, agent_type: "claude_code", message_count: 0, project_path: OLD_PATH, git_root: OLD_PATH, model: "glm-5.4", claude_profile: "claude-go", claude_profile_model: "glm-5.4" } as any },
    conversations: {},
  } as any);
  const claudeProfile = snapshotClaudeProfile(ID);
  useInboxStore.getState().updateSessionProject(ID, NEW_PATH);
  useInboxStore.getState().setConversationClaudeProfile(ID, null);
  return { path: PATHS, claudeProfile };
}

describe("rollBackRefusedProjectSwitch", () => {
  beforeEach(() => { useInboxStore.setState({ sessions: {}, conversations: {} } as any); });

  it("a refusal puts the path and the dropped profile back", () => {
    const prior = paintSwitch();
    expect(row().claude_profile).toBeUndefined();
    expect(rollBackRefusedProjectSwitch(new Error('Uncaught Error: This machine has no Claude provider profile "claude-go"'), IDS, prior)).toBe(true);
    expect(row()).toMatchObject({ project_path: OLD_PATH, claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
  });

  it("a write the engine dropped counts as a refusal", () => {
    const prior = paintSwitch();
    expect(rollBackRefusedProjectSwitch(new DispatchNotWiredError("convCommand", false), IDS, prior)).toBe(true);
    expect(row()).toMatchObject({ project_path: OLD_PATH, claude_profile: "claude-go" });
  });

  it("a transient failure leaves the row alone: the switch is still queued", () => {
    const prior = paintSwitch();
    expect(rollBackRefusedProjectSwitch(new Error("Your request timed out. Try again later"), IDS, prior)).toBe(false);
    expect(row().project_path).toBe(NEW_PATH);
    expect(row().claude_profile).toBeUndefined();
  });

  it("a parked write leaves the row alone: it applies on the next binding", () => {
    const prior = paintSwitch();
    expect(rollBackRefusedProjectSwitch(new DispatchNotWiredError("convCommand", true), IDS, prior)).toBe(false);
    expect(row().project_path).toBe(NEW_PATH);
    expect(row().claude_profile).toBeUndefined();
  });

  it("a pick made during the switch survives a refusal", () => {
    const prior = paintSwitch();
    useInboxStore.getState().setConversationClaudeProfile(ID, "claude-two", "m2");
    rollBackRefusedProjectSwitch(new Error("Uncaught Error: refused"), IDS, prior);
    expect(row()).toMatchObject({ claude_profile: "claude-two", claude_profile_model: "m2" });
    expect(row().project_path).toBe(OLD_PATH);
  });

  it("a path pick made during the switch survives a refusal", () => {
    const prior = paintSwitch();
    useInboxStore.getState().updateSessionProject(ID, "/third/place");
    rollBackRefusedProjectSwitch(new Error("Uncaught Error: refused"), IDS, prior);
    expect(row().project_path).toBe("/third/place");
    expect(row().claude_profile).toBe("claude-go");
  });

  it("puts the path and the profile back under the caller's id, the one the switch painted", () => {
    useInboxStore.setState({
      sessions: { [STUB]: { _id: STUB, session_id: STUB, agent_type: "claude_code", message_count: 0, project_path: NEW_PATH, model: "glm-5.4" } as any },
      conversations: {},
    } as any);
    const prior = { path: PATHS, claudeProfile: { profile: "claude-go", model: "glm-5.4", rowModel: "glm-5.4" } };
    rollBackRefusedProjectSwitch(new Error("Uncaught Error: refused"), SPLIT, prior);
    const st = useInboxStore.getState();
    expect((st.sessions[STUB] as any).project_path).toBe(OLD_PATH);
    expect(st.conversations[ID]).toBeUndefined();
    expect((st.sessions[STUB] as any).claude_profile).toBe("claude-go");
    expect(st.sessions[ID]).toBeUndefined();
  });

  it("a switch that dropped no profile has only its path to put back", () => {
    paintSwitch();
    useInboxStore.getState().setConversationClaudeProfile(ID, "claude-go", "glm-5.4");
    rollBackRefusedProjectSwitch(new Error("Uncaught Error: refused"), IDS, { path: PATHS });
    expect(row()).toMatchObject({ project_path: OLD_PATH, claude_profile: "claude-go" });
  });
});
