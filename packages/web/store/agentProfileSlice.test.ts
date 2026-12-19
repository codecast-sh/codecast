import { describe, expect, it, beforeEach } from "bun:test";
import { useInboxStore } from "./inboxStore";
import { agentProfileRowSig, agentProfileScopeMode, commitAgentProfilePick } from "../lib/agentProfilePick";

// A blank session's Codex profile choice: stamped on the stub by the new-session
// picker, folded into the create only when the machine it will run on can start
// that profile; and a person's name, icon and color for a profile, painted on the
// roster row (by agent, then profile id) before the server echoes them.

const REAL_ID = "jx70000000000000000000000profile";
const STUB = "stub-codex-profile";
const PROFILES = { hash: "a", collected_at: 1, can_launch: true, profiles: [{ id: "work", models: [{ id: "gpt-6-astra", name: "Astra" }] }, { id: "home", models: [] }] };

type DispatchCall = { action: string; args: any[] };

function installFakeDispatch(): { calls: DispatchCall[] } {
  const calls: DispatchCall[] = [];
  (useInboxStore.getState() as any)._setDispatch((action: string, args: any[]) => {
    calls.push({ action, args });
    return Promise.resolve(action === "createSession" ? REAL_ID : undefined);
  });
  return { calls };
}

const machine = (device_id: string, codex_profiles?: unknown) => ({
  device_id, is_remote: false, online: true, last_seen: 1000, local_project_roots: ["/repo"], ...(codex_profiles ? { codex_profiles } : {}),
});

function seedStub(targetDeviceId: string, agent = "codex") {
  useInboxStore.setState({
    sessions: {
      [STUB]: {
        _id: STUB, session_id: STUB, title: "New session", agent_type: agent, project_path: "/repo", git_root: "/repo",
        message_count: 0, is_idle: true, has_pending: false, started_at: 1, updated_at: 1, target_device_id: targetDeviceId,
      } as any,
    },
    conversations: {},
  } as any);
}

const createOpts = (calls: DispatchCall[]) => calls.find((c) => c.action === "createSession")?.args[0] ?? {};

describe("a blank session's Codex profile", () => {
  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, machineRoster: [], isolatedWorktreeMode: false } as any);
  });

  it("goes into the create with the profile's model id, on a machine that can start it", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    commitAgentProfilePick({ agent: "codex", conversationId: STUB, next: { profile: "work", model: "gpt-6-astra" } });

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls)).toMatchObject({ codex_profile: "work", model: "gpt-6-astra", target_device_id: "laptop" });
    expect(createOpts(calls).claude_profile).toBeUndefined();
    expect(useInboxStore.getState().sessions[STUB]?.model).toBe("gpt-6-astra");
  });

  it("with no model picked, sends the profile alone", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationCodexProfile(STUB, "home", null);

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).codex_profile).toBe("home");
    expect(createOpts(calls).model).toBeUndefined();
  });

  it("keeps the profile but not a model that machine's profile does not list", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationCodexProfile(STUB, "work", "from-another-machine");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).codex_profile).toBe("work");
    expect(createOpts(calls).model).toBeUndefined();
  });

  it("is dropped, not sent, when the machine has no such profile or cannot start one", async () => {
    const { calls } = installFakeDispatch();
    seedStub("desktop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES), machine("desktop")] } as any);
    useInboxStore.getState().setConversationCodexProfile(STUB, "work", "gpt-6-astra");
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(calls).codex_profile).toBeUndefined();
    expect(createOpts(calls).model).toBeUndefined();

    const next = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", { ...PROFILES, can_launch: undefined })] } as any);
    useInboxStore.getState().setConversationCodexProfile(STUB, "work", null);
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(next.calls).codex_profile).toBeUndefined();
  });

  it("is sent only on a Codex session", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop", "claude_code");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
    useInboxStore.getState().setConversationCodexProfile(STUB, "work", "gpt-6-astra");

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).agent_type).toBe("claude_code");
    expect(createOpts(calls).codex_profile).toBeUndefined();
  });

  it("a session with no profile starts exactly as before", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop");
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls).codex_profile).toBeUndefined();
  });

  it("going back to the default clears the profile and its model", () => {
    seedStub("laptop");
    const s = useInboxStore.getState();
    s.setConversationCodexProfile(STUB, "work", "gpt-6-astra");
    s.setConversationCodexProfile(STUB, null);
    expect(useInboxStore.getState().sessions[STUB]).toMatchObject({ codex_profile: undefined, codex_profile_model: undefined, model: undefined });
  });

  it("a session the server already has is not changed by a pick", () => {
    useInboxStore.setState({ sessions: { [REAL_ID]: { _id: REAL_ID, session_id: REAL_ID, agent_type: "codex", message_count: 1 } as any }, conversations: {} } as any);
    commitAgentProfilePick({ agent: "codex", conversationId: REAL_ID, next: { profile: "work", model: null } });
    expect((useInboxStore.getState().sessions[REAL_ID] as any).codex_profile).toBeUndefined();
    expect(agentProfileScopeMode("codex", REAL_ID, machine("laptop", PROFILES) as any, null)).not.toBe("rows");
    expect(agentProfileScopeMode("codex", STUB, machine("laptop", PROFILES) as any, null)).toBe("rows");
  });

  it("the roster signature moves with the report, the capability and the person's Codex looks only", () => {
    const base = machine("laptop", PROFILES) as any;
    expect(agentProfileRowSig({ ...base, codex_profiles: { ...PROFILES, can_launch: undefined } }, "codex")).not.toBe(agentProfileRowSig(base, "codex"));
    expect(agentProfileRowSig({ ...base, agent_profile_looks: { codex: { work: { name: "W" } } } }, "codex")).not.toBe(agentProfileRowSig(base, "codex"));
    expect(agentProfileRowSig({ ...base, agent_profile_looks: { opencode: { go: { name: "G" } } } }, "codex")).toBe(agentProfileRowSig(base, "codex"));
    expect(agentProfileRowSig(undefined, "codex")).toBe("");
  });
});

describe("setAgentProfileLook", () => {
  beforeEach(() => {
    installFakeDispatch();
    useInboxStore.setState({ machineRoster: [machine("laptop", PROFILES)] } as any);
  });

  it("paints the roster row at once, under its agent, and sends the change to the server", () => {
    const { calls } = installFakeDispatch();
    useInboxStore.getState().setAgentProfileLook("laptop", "codex", "work", { name: " Work  login ", icon: "cloud", color: "orange" });
    expect((useInboxStore.getState().machineRoster[0] as any).agent_profile_looks).toEqual({ codex: { work: { name: "Work login", icon: "cloud", color: "orange" } } });
    expect(calls.find((c) => c.action === "setAgentProfileLook")?.args).toEqual(["laptop", "codex", "work", { name: " Work  login ", icon: "cloud", color: "orange" }]);
  });

  it("clearing every field removes the look and then the agent's entry, and leaves another agent's looks", () => {
    const s = useInboxStore.getState();
    s.setAgentProfileLook("laptop", "opencode", "go", { color: "blue" });
    s.setAgentProfileLook("laptop", "codex", "work", { name: "Work", color: "cyan" });
    s.setAgentProfileLook("laptop", "codex", "work", { name: "", color: "" });
    expect((useInboxStore.getState().machineRoster[0] as any).agent_profile_looks).toEqual({ opencode: { go: { color: "blue" } } });
    s.setAgentProfileLook("laptop", "opencode", "go", { color: "" });
    expect((useInboxStore.getState().machineRoster[0] as any).agent_profile_looks).toBeUndefined();
  });
});

describe("a blank OpenCode session's profile", () => {
  const OPENCODE = { hash: "o", collected_at: 1, can_launch: true, profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k3" }] }, { id: "zen", models: [] }] };
  const opencodeMachine = (device_id: string, opencode_profiles?: unknown, codex_profiles?: unknown) => ({
    ...machine(device_id, codex_profiles), ...(opencode_profiles ? { opencode_profiles } : {}),
  });

  beforeEach(() => {
    useInboxStore.setState({ sessions: {}, conversations: {}, machineRoster: [], isolatedWorktreeMode: false } as any);
  });

  it("goes into the create with the profile's model id, on a machine that can start it, and under no other agent's field", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop", "opencode");
    useInboxStore.setState({ machineRoster: [opencodeMachine("laptop", OPENCODE, PROFILES)] } as any);
    commitAgentProfilePick({ agent: "opencode", conversationId: STUB, next: { profile: "go", model: "opencode-go/kimi-k3" } });

    await useInboxStore.getState().createSessionFromStub(STUB);

    expect(createOpts(calls)).toMatchObject({ agent_type: "opencode", opencode_profile: "go", model: "opencode-go/kimi-k3", target_device_id: "laptop" });
    expect(createOpts(calls).codex_profile).toBeUndefined();
    expect(createOpts(calls).claude_profile).toBeUndefined();
    expect(useInboxStore.getState().sessions[STUB]?.model).toBe("opencode-go/kimi-k3");
  });

  it("with no model picked, sends the profile alone, and drops a model the profile does not list", async () => {
    const first = installFakeDispatch();
    seedStub("laptop", "opencode");
    useInboxStore.setState({ machineRoster: [opencodeMachine("laptop", OPENCODE)] } as any);
    useInboxStore.getState().setConversationOpencodeProfile(STUB, "zen", null);
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(first.calls).opencode_profile).toBe("zen");
    expect(createOpts(first.calls).model).toBeUndefined();

    const second = installFakeDispatch();
    seedStub("laptop", "opencode");
    useInboxStore.getState().setConversationOpencodeProfile(STUB, "go", "from-another-machine");
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(second.calls).opencode_profile).toBe("go");
    expect(createOpts(second.calls).model).toBeUndefined();
  });

  it("is dropped, not sent, when the machine has no such profile or cannot start one", async () => {
    const { calls } = installFakeDispatch();
    seedStub("desktop", "opencode");
    useInboxStore.setState({ machineRoster: [opencodeMachine("laptop", OPENCODE), opencodeMachine("desktop")] } as any);
    useInboxStore.getState().setConversationOpencodeProfile(STUB, "go", "opencode-go/kimi-k3");
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(calls).opencode_profile).toBeUndefined();
    expect(createOpts(calls).model).toBeUndefined();

    const next = installFakeDispatch();
    seedStub("laptop", "opencode");
    useInboxStore.setState({ machineRoster: [opencodeMachine("laptop", { ...OPENCODE, can_launch: undefined })] } as any);
    useInboxStore.getState().setConversationOpencodeProfile(STUB, "go", null);
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(next.calls).opencode_profile).toBeUndefined();
  });

  it("is sent only on an OpenCode session, and a Codex pick on an OpenCode stub sends nothing", async () => {
    const { calls } = installFakeDispatch();
    seedStub("laptop", "codex");
    useInboxStore.setState({ machineRoster: [opencodeMachine("laptop", OPENCODE, PROFILES)] } as any);
    useInboxStore.getState().setConversationOpencodeProfile(STUB, "go", "opencode-go/kimi-k3");
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(calls).opencode_profile).toBeUndefined();

    const other = installFakeDispatch();
    seedStub("laptop", "opencode");
    useInboxStore.getState().setConversationCodexProfile(STUB, "work", "gpt-6-astra");
    await useInboxStore.getState().createSessionFromStub(STUB);
    expect(createOpts(other.calls).codex_profile).toBeUndefined();
    expect(createOpts(other.calls).opencode_profile).toBeUndefined();
  });

  it("going back to the default clears the profile and its model", () => {
    seedStub("laptop", "opencode");
    const s = useInboxStore.getState();
    s.setConversationOpencodeProfile(STUB, "go", "opencode-go/kimi-k3");
    s.setConversationOpencodeProfile(STUB, null);
    expect(useInboxStore.getState().sessions[STUB]).toMatchObject({ opencode_profile: undefined, opencode_profile_model: undefined, model: undefined });
  });

  it("a session the server already has is not changed by a pick, and gets no rows", () => {
    useInboxStore.setState({ sessions: { [REAL_ID]: { _id: REAL_ID, session_id: REAL_ID, agent_type: "opencode", message_count: 1 } as any }, conversations: {} } as any);
    commitAgentProfilePick({ agent: "opencode", conversationId: REAL_ID, next: { profile: "go", model: null } });
    expect((useInboxStore.getState().sessions[REAL_ID] as any).opencode_profile).toBeUndefined();
    const device = opencodeMachine("laptop", OPENCODE) as any;
    expect(agentProfileScopeMode("opencode", REAL_ID, device, null)).toBeNull();
    expect(agentProfileScopeMode("opencode", REAL_ID, device, "go")).toBe("locked");
    expect(agentProfileScopeMode("opencode", STUB, device, null)).toBe("rows");
  });

  it("the roster signature moves with the OpenCode report and looks only", () => {
    const base = opencodeMachine("laptop", OPENCODE, PROFILES) as any;
    expect(agentProfileRowSig({ ...base, opencode_profiles: { ...OPENCODE, hash: "o2" } }, "opencode")).not.toBe(agentProfileRowSig(base, "opencode"));
    expect(agentProfileRowSig({ ...base, agent_profile_looks: { opencode: { go: { name: "G" } } } }, "opencode")).not.toBe(agentProfileRowSig(base, "opencode"));
    expect(agentProfileRowSig({ ...base, agent_profile_looks: { codex: { work: { name: "W" } } } }, "opencode")).toBe(agentProfileRowSig(base, "opencode"));
    expect(agentProfileRowSig({ ...base, codex_profiles: { ...PROFILES, hash: "z" } }, "opencode")).toBe(agentProfileRowSig(base, "opencode"));
  });
});
