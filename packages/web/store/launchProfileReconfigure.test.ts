import { describe, expect, it, beforeEach } from "bun:test";
import { useInboxStore } from "./inboxStore";
import { launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";

// A stub whose create was parked (offline) is rekeyed to its real id once the
// create lands, and what the person picked on the stub after that create was
// enqueued is sent as one reconfigureSession (pendingLaunchReconfigure). The
// Claude provider profile rides it: the profile and the provider's model id
// when one is picked, an explicit null to go back to the default account.

const REAL_ID = "jx70000000000000000000000000prof"; // 32-char => isConvexId
const BASE = { agent_type: "claude_code", project_path: "/Users/me/proj", git_root: "/Users/me/proj" };

let refuse: string | null = null;
function fakeDispatch() {
  const calls: Array<{ action: string; args: any[] }> = [];
  (useInboxStore.getState() as any)._setDispatch((action: string, args: any[]) => {
    calls.push({ action, args });
    if (refuse && action === "convCommand" && args[1] === "reconfigureSession") {
      // The row keeps the pick the refused reconcile carried (the pill still shows it), as it does until the refusal is handled.
      useInboxStore.getState().setConversationClaudeProfile(args[0], "claude-go", "glm-5.4");
      return Promise.reject(new Error(refuse));
    }
    return Promise.resolve(undefined);
  });
  return calls;
}

const ROSTER = [
  { device_id: "laptop", claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [{ id: "glm-5.4", aliases: [] }] }] } },
  { device_id: "desktop" },
];

/** A parked stub holding `snapshot` (what its create carried) and `row` (what is on it now), then the create landing. */
async function land(stubId: string, snapshot: Record<string, unknown>, row: Record<string, unknown>) {
  const calls = fakeDispatch();
  useInboxStore.setState({
    machineRoster: ROSTER,
    sessions: { [stubId]: { _id: stubId, session_id: stubId, title: "New session", ...BASE, message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now(), ...row, _launchSnapshot: { ...BASE, ...snapshot } } as any },
    conversations: {},
    pendingMessages: {},
    pendingSessionCreates: {},
  } as any);
  useInboxStore.getState().syncTable("sessions", [{ _id: REAL_ID, session_id: stubId, title: "New session", ...BASE, message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now() } as any]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return calls.find((c) => c.action === "convCommand" && c.args[1] === "reconfigureSession")?.args[2];
}

describe("the parked create's launch reconfigure with a claude profile", () => {
  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, pendingSessionCreates: {}, bucketAssignments: {}, activeBucketFilter: null } as any);
  });

  it("sends the profile and the provider's model id picked after the create was parked", async () => {
    const args = await land("parkedprofilepickaaaaaa", {}, { claude_profile: "claude-go", model: "glm-5.4", claude_profile_model: "glm-5.4", target_device_id: "laptop" });
    expect(args).toMatchObject({ agent_type: "claude_code", claude_profile: "claude-go", model: "glm-5.4" });
  });

  it("a profile with no model of its own asks for the profile's default", async () => {
    const args = await land("parkedprofiledefaultaa", {}, { claude_profile: "claude-go", target_device_id: "laptop" });
    expect(args).toMatchObject({ claude_profile: "claude-go", model: "default" });
  });

  it("leaving a profile that the create carried sends an explicit null", async () => {
    const args = await land("parkedprofileleaveaaaa", { claude_profile: "claude-go", model: "glm-5.4" }, { model: "claude-opus" });
    expect(args.claude_profile).toBeNull();
    expect(args.model).toBe("opus");
  });

  it("a stub with no profile before or after sends no profile field at all", async () => {
    const args = await land("parkedprofilenoneaaaaa", {}, { model: "claude-sonnet" });
    expect(args).not.toHaveProperty("claude_profile");
  });

  it("a profile the stamped machine lacks is left, so the reconcile is not refused whole, and the row says Default", async () => {
    const args = await land("parkedprofilelacksaaaa", {}, { claude_profile: "claude-go", model: "glm-5.4", claude_profile_model: "glm-5.4", target_device_id: "desktop", effort: "high" });
    expect(args).toMatchObject({ claude_profile: null, model: "default", effort: "high" });
    expect(useInboxStore.getState().sessions[REAL_ID]?.claude_profile).toBeUndefined();
  });

  it("a refused reconcile puts the row back to the profile the create carried, not the refused pick", async () => {
    refuse = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to change a session's Claude provider profile";
    try {
      await land("parkedprofilerefusedaaa", {}, { claude_profile: "claude-go", model: "glm-5.4", claude_profile_model: "glm-5.4", target_device_id: "laptop" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally { refuse = null; }
    expect(useInboxStore.getState().sessions[REAL_ID]?.claude_profile).toBeUndefined();
  });

  it("reads the machine that owns the session before the one it was pointed at, as the picker does", async () => {
    // Routing placed the session on the laptop although the pick said desktop: the laptop is the truth.
    const args = await land("parkedprofileownedaaaa", {}, { claude_profile: "claude-go", model: "glm-5.4", claude_profile_model: "glm-5.4", owner_device_id: "laptop", target_device_id: "desktop" });
    expect(args).toMatchObject({ claude_profile: "claude-go", model: "glm-5.4" });
  });
});

describe("launchDeviceId", () => {
  it("is the owner once there is one, else the pick, in snake and camel rows alike", () => {
    expect(launchDeviceId({ owner_device_id: "a", target_device_id: "b" })).toBe("a");
    expect(launchDeviceId({ ownerDeviceId: "a", targetDeviceId: "b" })).toBe("a");
    expect(launchDeviceId({ target_device_id: "b" })).toBe("b");
    expect(launchDeviceId({ owner_device_id: null, targetDeviceId: "b" })).toBe("b");
    expect(launchDeviceId(undefined)).toBeUndefined();
  });
});
