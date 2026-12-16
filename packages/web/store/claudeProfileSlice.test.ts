import { describe, expect, it, beforeEach } from "bun:test";
import { useInboxStore } from "./inboxStore";

// A blank session's Claude provider profile choice: stamped on the stub by the
// new-session picker, folded into the create only when the machine it will run
// on can start that profile; and a person's name, icon and color for a profile,
// painted on the roster row before the server echoes them.

const REAL_ID = "jx70000000000000000000000profile";
const STUB = "stub-claude-profile";
const PROFILES = { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [{ id: "kimi-k3.1-pro", name: "Kimi", aliases: [] }] }] };

type DispatchCall = { action: string; args: any[] };

function installFakeDispatch(): { calls: DispatchCall[] } {
  const calls: DispatchCall[] = [];
  (useInboxStore.getState() as any)._setDispatch((action: string, args: any[]) => {
    calls.push({ action, args });
    return Promise.resolve(action === "createSession" ? REAL_ID : undefined);
  });
  return { calls };
}

const machine = (device_id: string, claude_profiles?: unknown) => ({
  device_id, is_remote: false, online: true, last_seen: 1000, local_project_roots: ["/repo"], ...(claude_profiles ? { claude_profiles } : {}),
});

function seedStub(targetDeviceId: string) {
  useInboxStore.setState({
    sessions: {
      [STUB]: {
        _id: STUB, session_id: STUB, title: "New session", agent_type: "claude_code", project_path: "/repo", git_root: "/repo",
        message_count: 0, is_idle: true, has_pending: false, started_at: 1, updated_at: 1, target_device_id: targetDeviceId,
      } as any,
    },
    conversations: {},
  } as any);
}

const createOpts = (calls: DispatchCall[]) => calls.find((c) => c.action === "createSession")?.args[0] ?? {};

describe("a blank session's Claude provider profile", () => {
  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, machineRoster: [], isolatedWorktreeMode: false } as any);
  });

  it("goes into the create with the profile's model id, on a machine that can start it", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", "kimi-k3.1-pro");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls)).toMatchObject({ claude_profile: "claude-go", model: "kimi-k3.1-pro", target_device_id: "laptop" });
    // The row keeps the provider's id as typed, not a Claude catalog name.
    expect(useInboxStore.getState().sessions[STUB]?.model).toBe("kimi-k3.1-pro");
  });

  it("with no model picked, sends the profile alone", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", null);

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).claude_profile).toBe("claude-go");
    expect(createOpts(calls).model).toBeUndefined();
  });

  it("keeps the profile but not a model that machine's profile does not list", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", "from-another-machine");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).claude_profile).toBe("claude-go");
    expect(createOpts(calls).model).toBeUndefined();
  });

  it("is dropped, not sent, when the machine it will run on has no such profile", async () => {
    const { calls } = installFakeDispatch();
    seedStub("desktop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES), machine("desktop")] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", "kimi-k3.1-pro");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).claude_profile).toBeUndefined();
    expect(createOpts(calls).model).toBeUndefined();
  });

  it("is dropped when the machine's daemon reports profiles it cannot start", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", { ...PROFILES, can_launch: undefined })] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", null);

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).claude_profile).toBeUndefined();
  });

  it("is not sent once the stub is switched to another agent", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationClaudeProfile(STUB, "claude-go", "kimi-k3.1-pro");
    useInboxStore.getState().setConversationAgent(STUB, "codex");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).agent_type).toBe("codex");
    expect(createOpts(calls).claude_profile).toBeUndefined();
  });

  it("a session with no profile starts exactly as before", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationModel(STUB, { model: "claude-opus" });

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).claude_profile).toBeUndefined();
    expect(createOpts(calls).model).toBe("opus");
  });

  it("going back to the default clears the profile and its model", () => {
    seedStub("laptop");
    const s = useInboxStore.getState();
    s.setConversationClaudeProfile(STUB, "claude-go", "kimi-k3.1-pro");
    s.setConversationClaudeProfile(STUB, null);
    expect(useInboxStore.getState().sessions[STUB]).toMatchObject({ claude_profile: undefined, claude_profile_model: undefined, model: undefined });
  });
});

describe("setClaudeProfileLook", () => {
  beforeEach(() => {
    installFakeDispatch();
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
  });

  it("paints the roster row at once and sends the change to the server", () => {
    const { calls } = installFakeDispatch();
    useInboxStore.getState().setClaudeProfileLook("laptop", "claude-go", { name: " Kimi  via Go ", icon: "opencode", color: "orange" });
    expect((useInboxStore.getState().machineRoster[0] as any).claude_profile_looks).toEqual({ "claude-go": { name: "Kimi via Go", icon: "opencode", color: "orange" } });
    expect(calls.find((c) => c.action === "setClaudeProfileLook")?.args).toEqual(["laptop", "claude-go", { name: " Kimi  via Go ", icon: "opencode", color: "orange" }]);
  });

  it("clearing every field removes the look", () => {
    const s = useInboxStore.getState();
    s.setClaudeProfileLook("laptop", "claude-go", { name: "Go", color: "cyan" });
    s.setClaudeProfileLook("laptop", "claude-go", { name: "", color: "" });
    expect((useInboxStore.getState().machineRoster[0] as any).claude_profile_looks).toBeUndefined();
  });
});
