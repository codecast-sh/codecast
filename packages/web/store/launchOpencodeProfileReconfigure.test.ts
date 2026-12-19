import { describe, expect, it, beforeEach } from "bun:test";
import { useInboxStore } from "./inboxStore";

// An OpenCode stub picked onto another profile while its create is still parked
// (offline outbox): the pick must reach the server at rekey, as one
// reconfigureSession carrying opencode_profile and the profile's own model id.
// Without it the server keeps the create's profile while the picker shows the
// new one.

const REAL_ID = "jx7000000000000000000000opencode";
const BASE = { agent_type: "opencode", project_path: "/Users/me/proj", git_root: "/Users/me/proj" };
const ROSTER = [
  {
    device_id: "laptop",
    codex_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [{ id: "gpt-x" }] }] },
    opencode_profiles: { hash: "o", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "go/kimi-x" }] }, { id: "zen", models: [{ id: "zen/glm-y" }, { id: "go/kimi-x" }] }] },
    claude_profiles: { hash: "c", collected_at: 1, can_launch: true, profiles: [{ id: "zai", models: [{ id: "glm-5.4", aliases: [] }] }] },
  },
  { device_id: "desktop" },
];

let refuse: string | null = null;
function fakeDispatch() {
  const calls: Array<{ action: string; args: any[] }> = [];
  (useInboxStore.getState() as any)._setDispatch((action: string, args: any[]) => {
    calls.push({ action, args });
    if (refuse && action === "convCommand" && args[1] === "reconfigureSession") return Promise.reject(new Error(refuse));
    return Promise.resolve(undefined);
  });
  return calls;
}

/**
 * A parked stub holding `snapshot` (what its create carried) and `row` (what is on it now), then the create landing.
 * A row on another agent than the create's got there through setConversationAgent (which locks it until the server
 * echoes), and the echo carries the agent the create made.
 */
async function land(stubId: string, snapshot: Record<string, unknown>, row: Record<string, unknown>) {
  const calls = fakeDispatch();
  const created = { ...BASE, ...snapshot };
  const { agent_type: rowAgent, ...rest } = { ...BASE, ...row } as Record<string, any>;
  useInboxStore.setState({
    machineRoster: ROSTER,
    sessions: { [stubId]: { _id: stubId, session_id: stubId, title: "New session", ...BASE, agent_type: created.agent_type, message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now(), _launchSnapshot: created } as any },
    conversations: {},
    pendingMessages: {},
    pendingSessionCreates: {},
  } as any);
  if (rowAgent !== created.agent_type) useInboxStore.getState().setConversationAgent(stubId, rowAgent);
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [stubId]: { ...s.sessions[stubId], ...rest } } }) as any);
  useInboxStore.getState().syncTable("sessions", [{ _id: REAL_ID, session_id: stubId, title: "New session", ...BASE, agent_type: created.agent_type, message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now() } as any]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  return calls.find((c) => c.action === "convCommand" && c.args[1] === "reconfigureSession")?.args[2];
}

describe("the parked create's launch reconfigure with an opencode profile", () => {
  beforeEach(() => {
    refuse = null;
    useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, pendingSessionCreates: {}, bucketAssignments: {}, activeBucketFilter: null } as any);
  });

  it("a profile picked while the create is in flight is sent with its own model at rekey", async () => {
    // The create carried `go` on go/kimi-x; the picker then moved the stub to `zen` on zen/glm-y.
    const stub = "opencodepickinflightaaa";
    const calls = fakeDispatch();
    useInboxStore.setState({ machineRoster: ROSTER, sessions: {}, conversations: {}, pendingMessages: {}, pendingSessionCreates: {} } as any);
    const store = useInboxStore.getState();
    store.setConversationOpencodeProfile(stub, "go", "go/kimi-x");
    useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [stub]: { ...s.sessions[stub], _id: stub, session_id: stub, title: "New session", ...BASE, target_device_id: "laptop", message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now() } } }) as any);
    void store.createSession({ ...BASE, session_id: stub, target_device_id: "laptop", opencode_profile: "go", model: "go/kimi-x" } as any).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    useInboxStore.getState().setConversationOpencodeProfile(stub, "zen", "zen/glm-y");
    useInboxStore.getState().syncTable("sessions", [{ _id: REAL_ID, session_id: stub, title: "New session", ...BASE, message_count: 0, is_idle: true, has_pending: false, updated_at: Date.now() } as any]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const args = calls.find((c) => c.action === "convCommand" && c.args[1] === "reconfigureSession")?.args[2];
    expect(args).toMatchObject({ agent_type: "opencode", opencode_profile: "zen", model: "zen/glm-y" });
    expect(useInboxStore.getState().sessions[REAL_ID]).toMatchObject({ opencode_profile: "zen", opencode_profile_model: "zen/glm-y" });
  });

  it("sends the profile and the profile's model id picked after the create was parked", async () => {
    const args = await land("opencodeparkedpickaaaaa", {}, { opencode_profile: "zen", model: "zen/glm-y", opencode_profile_model: "zen/glm-y", target_device_id: "laptop" });
    expect(args).toMatchObject({ opencode_profile: "zen", model: "zen/glm-y" });
    expect(args).not.toHaveProperty("claude_profile");
    expect(args).not.toHaveProperty("codex_profile");
  });

  it("a profile picked on the same model id still reaches the server, though only the profile differs", async () => {
    const args = await land("opencodesamemodelaaaaaa", { opencode_profile: "go", model: "go/kimi-x" }, { opencode_profile: "zen", opencode_profile_model: "go/kimi-x", model: "go/kimi-x", target_device_id: "laptop" });
    expect(args).toMatchObject({ opencode_profile: "zen", model: "go/kimi-x" });
  });

  it("a profile with no model of its own asks for the profile's default", async () => {
    const args = await land("opencodeparkeddefaultaa", { opencode_profile: "go", model: "go/kimi-x" }, { opencode_profile: "zen", target_device_id: "laptop" });
    expect(args).toMatchObject({ opencode_profile: "zen", model: "default" });
  });

  it("leaving a profile the create carried sends an explicit null", async () => {
    const args = await land("opencodeparkedleaveaaaa", { opencode_profile: "go", model: "go/kimi-x" }, { target_device_id: "laptop" });
    expect(args.opencode_profile).toBeNull();
    expect(args).not.toHaveProperty("codex_profile");
  });

  it("a stub with no profile before or after sends no opencode profile at all", async () => {
    const args = await land("opencodeparkednoneaaaaa", {}, { model: "go/kimi-x", effort: "high" });
    expect(args).not.toHaveProperty("opencode_profile");
  });

  it("a profile the stamped machine lacks is left, so the reconcile is not refused whole", async () => {
    const args = await land("opencodeparkedlacksaaaa", {}, { opencode_profile: "zen", model: "zen/glm-y", opencode_profile_model: "zen/glm-y", target_device_id: "desktop", effort: "high" });
    expect(args).toMatchObject({ opencode_profile: null, model: "default", effort: "high" });
    expect(useInboxStore.getState().sessions[REAL_ID]?.opencode_profile).toBeUndefined();
  });

  it("a refused reconcile puts the row back to the profile the create carried", async () => {
    refuse = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to start sessions under an OpenCode profile";
    await land("opencodeparkedrefusedaaa", { opencode_profile: "go", model: "go/kimi-x" }, { opencode_profile: "zen", model: "zen/glm-y", opencode_profile_model: "zen/glm-y", target_device_id: "laptop" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useInboxStore.getState().sessions[REAL_ID]).toMatchObject({ opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x" });
  });

  // The picker switched the agent and picked a profile on the new one before the create's echo.
  const CLAUDE_ON_ZAI = { agent_type: "claude_code", claude_profile: "zai", model: "glm-5.4" };
  const CODEX_ON_WORK = { agent_type: "codex", codex_profile: "work", model: "gpt-x" };
  const OPENCODE_ON_GO = { agent_type: "opencode", opencode_profile: "go", model: "go/kimi-x" };
  const ROW_CLAUDE = { agent_type: "claude_code", claude_profile: "zai", claude_profile_model: "glm-5.4", model: "glm-5.4", target_device_id: "laptop" };
  const ROW_CODEX = { agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-x", model: "gpt-x", target_device_id: "laptop" };
  const ROW_OPENCODE = { agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x", target_device_id: "laptop" };

  it("Claude zai switched to OpenCode go before the echo sends both profiles, the left one as null, and the row ends OpenCode on go", async () => {
    const args = await land("switchclaudetoopencodea", CLAUDE_ON_ZAI, ROW_OPENCODE);
    expect(args).toMatchObject({ agent_type: "opencode", claude_profile: null, opencode_profile: "go", model: "go/kimi-x" });
    expect(useInboxStore.getState().sessions[REAL_ID]).toMatchObject({ agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "go/kimi-x" });
    expect(useInboxStore.getState().sessions[REAL_ID]?.claude_profile).toBeUndefined();
  });

  it("Codex work switched to OpenCode go before the echo: the left Codex profile goes as null", async () => {
    const args = await land("switchcodextoopencodeaa", CODEX_ON_WORK, ROW_OPENCODE);
    expect(args).toMatchObject({ agent_type: "opencode", codex_profile: null, opencode_profile: "go", model: "go/kimi-x" });
    expect(useInboxStore.getState().sessions[REAL_ID]?.codex_profile).toBeUndefined();
  });

  it("OpenCode go switched to Claude zai and to Codex work before the echo: the mirrors", async () => {
    const toClaude = await land("switchopencodetoclaude", OPENCODE_ON_GO, ROW_CLAUDE);
    expect(toClaude).toMatchObject({ agent_type: "claude_code", opencode_profile: null, claude_profile: "zai", model: "glm-5.4" });
    expect(useInboxStore.getState().sessions[REAL_ID]).toMatchObject({ agent_type: "claude_code", claude_profile: "zai" });
    expect(useInboxStore.getState().sessions[REAL_ID]?.opencode_profile).toBeUndefined();
    const toCodex = await land("switchopencodetocodexaa", OPENCODE_ON_GO, ROW_CODEX);
    expect(toCodex).toMatchObject({ agent_type: "codex", opencode_profile: null, codex_profile: "work", model: "gpt-x" });
  });

  it("a refused switch plus pick (Claude zai to OpenCode go) puts both fields and the agent back, never Claude zai beside OpenCode go", async () => {
    refuse = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to start sessions under an OpenCode profile";
    await land("switchrefusedtoopencodea", CLAUDE_ON_ZAI, ROW_OPENCODE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row: any = useInboxStore.getState().sessions[REAL_ID];
    expect(row).toMatchObject({ agent_type: "claude_code", claude_profile: "zai", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    expect(row.opencode_profile).toBeUndefined();
    expect(row.opencode_profile_model).toBeUndefined();
  });

  it("a refused switch plus pick (OpenCode go to Claude zai) puts the agent and the OpenCode profile back", async () => {
    refuse = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to change a provider profile";
    await land("switchrefusedtoclaudeaaa", OPENCODE_ON_GO, ROW_CLAUDE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row: any = useInboxStore.getState().sessions[REAL_ID];
    expect(row).toMatchObject({ agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x" });
    expect(row.claude_profile).toBeUndefined();
  });

  it("a refused switch plus pick (OpenCode go to Codex work) puts both fields and the agent back: the mirror", async () => {
    refuse = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to start sessions under a Codex profile";
    await land("switchrefusedfromopencod", OPENCODE_ON_GO, ROW_CODEX);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row: any = useInboxStore.getState().sessions[REAL_ID];
    expect(row).toMatchObject({ agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x" });
    expect(row.codex_profile).toBeUndefined();
    expect(row.codex_profile_model).toBeUndefined();
  });
});
