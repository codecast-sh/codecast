import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { DispatchNotWiredError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { claudeProfileRowSig, claudeProfileScopeMode, commitClaudeProfilePick, profileRowsOffered, restoreClaudeProfile, snapshotClaudeProfile, viewerRunsSession } from "./claudeProfilePick";
import { liveSessionMetaOf } from "../hooks/useLiveSessionMeta";

// The picker's profile choice: always painted on the row at once; a session
// that exists on the server is reconfigured with the profile and the profile's
// own model id; a refusal puts the previous choice back and says why.

const REAL = "jx70000000000000000000000profile";
const STUB = "stub-pick";
const calls: Array<[string, string, unknown]> = [];
let refuse: Error | null = null;

// seed() swaps convCommand for a fake that may reject; the real one is put back
// so a later file in the same process (launchProfileReconfigure) sees none of it.
const realConvCommand = useInboxStore.getState().convCommand;
afterEach(() => { useInboxStore.setState({ convCommand: realConvCommand } as any); });

const seed = (id: string) => useInboxStore.setState({
  sessions: { [id]: { _id: id, session_id: id, agent_type: "claude_code", message_count: 0 } as any },
  conversations: {},
  convCommand: (cid: string, name: string, args: unknown) => { calls.push([cid, name, args]); return refuse ? Promise.reject(refuse) : Promise.resolve(undefined); },
} as any);

describe("commitClaudeProfilePick", () => {
  beforeEach(() => { calls.length = 0; refuse = null; });

  it("on a stub only paints the row; the create carries it", async () => {
    seed(STUB);
    await commitClaudeProfilePick({ conversationId: STUB, prev: { profile: null, model: null }, next: { profile: "claude-go", model: "glm-5.4" }, notify: () => {} });
    expect(useInboxStore.getState().sessions[STUB]).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect(calls).toEqual([]);
  });

  it("on a created session reconfigures it with the profile and its model id", async () => {
    seed(REAL);
    await commitClaudeProfilePick({ conversationId: REAL, prev: { profile: null, model: null }, next: { profile: "claude-go", model: "glm-5.4" }, notify: () => {} });
    expect(calls).toEqual([[REAL, "reconfigureSession", { claude_profile: "claude-go", model: "glm-5.4" }]]);
  });

  it("a profile with no model asks for the profile's own default, and Default leaves the profile", async () => {
    seed(REAL);
    await commitClaudeProfilePick({ conversationId: REAL, prev: { profile: null, model: null }, next: { profile: "claude-go", model: null }, notify: () => {} });
    await commitClaudeProfilePick({ conversationId: REAL, prev: { profile: "claude-go", model: null }, next: { profile: null, model: null }, notify: () => {} });
    expect(calls.map((c) => c[2])).toEqual([{ claude_profile: "claude-go", model: "default" }, { claude_profile: null, model: "default" }]);
    expect(useInboxStore.getState().sessions[REAL]?.claude_profile).toBeUndefined();
  });

  it("a refusal puts the previous choice back and reports it", async () => {
    seed(REAL);
    refuse = new Error('Uncaught Error: This machine has no Claude provider profile "claude-go"');
    const said: string[] = [];
    await commitClaudeProfilePick({ conversationId: REAL, prev: { profile: null, model: null }, next: { profile: "claude-go", model: null }, notify: (m) => said.push(m) });
    expect(useInboxStore.getState().sessions[REAL]?.claude_profile).toBeUndefined();
    expect(said).toEqual(['This machine has no Claude provider profile "claude-go"']);
  });

  it("a refusal puts the row's catalog model back, locally and on the wire", async () => {
    seed(REAL);
    useInboxStore.setState({ sessions: { [REAL]: { ...useInboxStore.getState().sessions[REAL], model: "opus" } as any } } as any);
    refuse = new Error("Uncaught Error: refused");
    await commitClaudeProfilePick({ conversationId: REAL, prev: { profile: null, model: null }, next: { profile: "claude-go", model: "glm-5.4" }, notify: () => {} });
    expect(useInboxStore.getState().sessions[REAL]).toMatchObject({ model: "opus" });
    expect(useInboxStore.getState().sessions[REAL]?.claude_profile).toBeUndefined();
  });
});

describe("picks that overlap on one session", () => {
  const REFUSAL = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to change a session's Claude provider profile";
  type Call = { profile: string | null; settle: (e?: Error) => void };
  const rig = () => {
    seed(REAL);
    useInboxStore.setState({ sessions: { [REAL]: { ...useInboxStore.getState().sessions[REAL], model: "opus" } as any } } as any);
    const calls: Call[] = [];
    useInboxStore.setState({
      convCommand: (_c: string, _n: string, args: any) => new Promise((resolve, reject) => { calls.push({ profile: args.claude_profile, settle: (e) => (e ? reject(e) : resolve(undefined)) }); }),
    } as any);
    const said: string[] = [];
    const pick = (profile: string | null, model: string | null) => commitClaudeProfilePick({
      conversationId: REAL, prev: { profile: null, model: null }, next: { profile, model }, notify: (m) => said.push(m),
    });
    const row = () => useInboxStore.getState().sessions[REAL] as any;
    return { calls, said, pick, row };
  };

  it("both refused: the row ends on what the server held before either", async () => {
    const { calls, pick, row } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([a, b]);
    expect(row().claude_profile).toBeUndefined();
    expect(row().model).toBe("opus");
  });

  it("the first refused and the second accepted: the second stays", async () => {
    const { calls, pick, row } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle();
    await Promise.all([a, b]);
    expect(row()).toMatchObject({ claude_profile: "claude-b", claude_profile_model: "m-b" });
  });

  it("the first accepted and the second refused: the row goes back to the first", async () => {
    const { calls, pick, row } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    calls[0].settle();
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([a, b]);
    expect(row()).toMatchObject({ claude_profile: "claude-a", claude_profile_model: "m-a", model: "m-a" });
  });

  it("the same pick twice, the first refused and the second accepted: the second stays, by order not by value", async () => {
    const { calls, pick, row } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-a", "m-a");
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle();
    await Promise.all([a, b]);
    expect(row()).toMatchObject({ claude_profile: "claude-a", claude_profile_model: "m-a", model: "m-a" });
  });

  it("x then y then x again: only the newest pick's refusal rolls back", async () => {
    const { calls, pick, row } = rig();
    const x1 = pick("claude-a", "m-a");
    const y = pick("claude-b", "m-b");
    const x2 = pick("claude-a", "m-a");
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([x1, y]);
    expect(row()).toMatchObject({ claude_profile: "claude-a" });
    calls[2].settle(new Error(REFUSAL));
    await Promise.all([x1, y, x2]);
    expect(row().claude_profile).toBeUndefined();
    expect(row().model).toBe("opus");
  });

  it("a refusal that is not permanent leaves the row alone: the outbox drives it again", async () => {
    const { calls, pick, row } = rig();
    const a = pick("claude-a", "m-a");
    calls[0].settle(new Error("Network request failed"));
    await a;
    expect(row()).toMatchObject({ claude_profile: "claude-a" });
  });

  it("a write the engine dropped is said as the plain failure, not its internal text", async () => {
    const { calls, said, pick } = rig();
    const a = pick("claude-a", "m-a");
    calls[0].settle(new DispatchNotWiredError("convCommand", false));
    await a;
    expect(said).toEqual(["Failed to switch profile"]);
  });

  it("a refusal is said once, in plain words, not as the raw server error", async () => {
    const { calls, said, pick } = rig();
    const a = pick("claude-a", "m-a");
    calls[0].settle(new Error(REFUSAL));
    await a;
    expect(said).toEqual(["Update codecast on this machine to change a session's Claude provider profile"]);
  });
});

describe("a machine switch that drops the profile and is refused", () => {
  it("puts the profile, its model and the row's catalog model back", () => {
    seed(REAL);
    useInboxStore.setState({ sessions: { [REAL]: { ...useInboxStore.getState().sessions[REAL], model: "glm-5.4", claude_profile: "claude-go", claude_profile_model: "glm-5.4" } as any } } as any);
    const before = snapshotClaudeProfile(REAL);
    useInboxStore.getState().setConversationClaudeProfile(REAL, null);
    expect(useInboxStore.getState().sessions[REAL]?.claude_profile).toBeUndefined();
    restoreClaudeProfile(REAL, before, { profile: null, model: null });
    expect(useInboxStore.getState().sessions[REAL]).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
  });
});

describe("profileRowsOffered", () => {
  const profiles = [{ id: "claude-go", models: [] }];
  const device = (over: Record<string, unknown> = {}) => ({ claude_profiles: { hash: "h", can_launch: true, profiles, ...over } }) as any;

  it("a session already on the server is offered rows only on a daemon that follows a profile change", () => {
    expect(profileRowsOffered(REAL, device({ live_profile: true }))).toBe(true);
    expect(profileRowsOffered(REAL, device())).toBe(false);
    expect(profileRowsOffered(REAL, device({ live_profile: false }))).toBe(false);
  });

  it("a new session keeps the rows on any machine that can launch a profile", () => {
    expect(profileRowsOffered(STUB, device())).toBe(true);
    expect(profileRowsOffered(STUB, device({ can_launch: false }))).toBe(false);
    expect(profileRowsOffered(STUB, undefined)).toBe(false);
  });

  it("the launch picker asks it, with the roster row it already reads", () => {
    const src = readFileSync(new URL("../components/ModelEffortPicker.tsx", import.meta.url), "utf8");
    const hook = src.slice(src.indexOf("function useLaunchClaudeProfile("), src.indexOf("/** The launch model as a trigger shows it"));
    expect(hook).toContain("claudeProfileScopeMode(conversationId, device, current.profile)");
    expect(hook).not.toContain("launchableClaudeProfiles(");
  });

  it("a session already on a profile keeps showing it, locked, on a daemon that cannot follow a change", () => {
    expect(claudeProfileScopeMode(REAL, device(), "claude-go")).toBe("locked");
    expect(claudeProfileScopeMode(REAL, device(), null)).toBe(null);
    expect(claudeProfileScopeMode(REAL, device({ can_launch: false }), "claude-go")).toBe(null);
    expect(claudeProfileScopeMode(REAL, device({ live_profile: true }), "claude-go")).toBe("rows");
    expect(claudeProfileScopeMode(STUB, device(), null)).toBe("rows");
  });

  it("a locked scope hides the switch rows and keeps the profile's model rows", () => {
    const src = readFileSync(new URL("../components/ModelEffortPicker.tsx", import.meta.url), "utf8");
    expect(src).toContain("{claudeProfile && !claudeProfile.locked && <ClaudeProfileRows");
    expect(src).toContain("{claudeProfile?.profile ? <ClaudeProfileModelRows");
  });

  it("the roster signature moves when the capability does, so the picker re-reads the row", () => {
    expect(claudeProfileRowSig(device({ live_profile: true }))).not.toBe(claudeProfileRowSig(device()));
  });
});

describe("liveSessionMetaOf", () => {
  it("reads a null profile on the conversation row as cleared, not as the stale session row's", () => {
    useInboxStore.setState({
      sessions: { [REAL]: { _id: REAL, session_id: REAL, agent_type: "claude_code", claude_profile: "claude-go", claude_profile_model: "glm-5.4" } as any },
      conversations: { [REAL]: { _id: REAL, session_id: REAL, agent_type: "claude_code", claude_profile: null, claude_profile_model: null } as any },
    } as any);
    const meta = liveSessionMetaOf(useInboxStore.getState(), REAL);
    expect(meta?.claudeProfile).toBeUndefined();
    expect(meta?.claudeProfileModel).toBeUndefined();
  });
});

describe("claudeProfileRowSig", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    device_id: "laptop", last_seen: 1, claude_profiles: { hash: "h1", can_launch: true, profiles: [{ id: "claude-go", models: [] }] },
    claude_profile_looks: { "claude-go": { name: "Go" } }, ...over,
  }) as any;

  it("holds still while the roster row churns with heartbeats and telemetry", () => {
    const before = claudeProfileRowSig(row());
    expect(claudeProfileRowSig(row({ last_seen: 99, sync_state: { lag: 4 }, settings: { x: 1 } }))).toBe(before);
  });

  it("changes when the profile report, launchability or a look does", () => {
    const before = claudeProfileRowSig(row());
    expect(claudeProfileRowSig(row({ claude_profiles: { hash: "h2", can_launch: true, profiles: [] } }))).not.toBe(before);
    expect(claudeProfileRowSig(row({ claude_profiles: { hash: "h1", can_launch: false, profiles: [] } }))).not.toBe(before);
    expect(claudeProfileRowSig(row({ claude_profile_looks: { "claude-go": { name: "Go", color: "blue" } } }))).not.toBe(before);
    expect(claudeProfileRowSig(row({ claude_profile_looks: undefined }))).not.toBe(before);
    expect(claudeProfileRowSig(undefined)).toBe("");
  });
});

describe("viewerRunsSession", () => {
  it("shows the profile rows to the runner and to the author of a stub, not to a co-owner", () => {
    expect(viewerRunsSession({ user_id: "u1" }, "u1")).toBe(true);
    expect(viewerRunsSession({}, "u1")).toBe(true);
    expect(viewerRunsSession(undefined, undefined)).toBe(true);
    expect(viewerRunsSession({ user_id: "u1" }, "u2")).toBe(false);
    expect(viewerRunsSession({ user_id: "u1" }, undefined)).toBe(false);
  });
});
