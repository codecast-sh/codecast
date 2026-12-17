import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { DispatchNotWiredError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { claudeProfileRowSig, claudeProfileScopeMode, commitClaudeProfilePick, profileRowsOffered, viewerRunsSession } from "./claudeProfilePick";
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
    await commitClaudeProfilePick({ conversationId: STUB, next: { profile: "claude-go", model: "glm-5.4" }, notify: () => {} });
    expect(useInboxStore.getState().sessions[STUB]).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect(calls).toEqual([]);
  });

  it("on a created session reconfigures it with the profile and its model id", async () => {
    seed(REAL);
    await commitClaudeProfilePick({ conversationId: REAL, next: { profile: "claude-go", model: "glm-5.4" }, notify: () => {} });
    expect(calls).toEqual([[REAL, "reconfigureSession", { claude_profile: "claude-go", model: "glm-5.4" }]]);
  });

  it("a profile with no model asks for the profile's own default, and Default leaves the profile", async () => {
    seed(REAL);
    await commitClaudeProfilePick({ conversationId: REAL, next: { profile: "claude-go", model: null }, notify: () => {} });
    await commitClaudeProfilePick({ conversationId: REAL, next: { profile: null, model: null }, notify: () => {} });
    expect(calls.map((c) => c[2])).toEqual([{ claude_profile: "claude-go", model: "default" }, { claude_profile: null, model: "default" }]);
  });
});

// The real command: it paints the pick in its own draft, and the engine takes a
// refused pick back only where no later pick owns the field.
describe("picks on the real store", () => {
  const REFUSAL = "[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to change a session's Claude provider profile";
  type Call = { profile: string | null; settle: (e?: Error) => void };
  const owner = {};
  afterEach(() => { (useInboxStore.getState() as any)._clearDispatch(owner); });
  const rig = () => {
    useInboxStore.setState({
      sessions: { [REAL]: { _id: REAL, session_id: REAL, agent_type: "claude_code", message_count: 0, model: "opus" } as any },
      conversations: {},
      pending: {},
    } as any);
    const calls: Call[] = [];
    (useInboxStore.getState() as any)._setDispatch((_a: string, args: any[]) => new Promise((resolve, reject) => {
      calls.push({ profile: args[2]?.claude_profile, settle: (e) => (e ? reject(e) : resolve(null)) });
    }), { owner });
    const said: string[] = [];
    const pick = (profile: string | null, model: string | null) => commitClaudeProfilePick({
      conversationId: REAL, next: { profile, model }, notify: (m) => said.push(m),
    });
    const row = () => useInboxStore.getState().sessions[REAL] as any;
    const sent = async (n: number) => { for (let i = 0; i < 100 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 1)); };
    return { calls, said, pick, row, sent };
  };

  it("paints at once, and a refusal puts the row's catalog model back and says why", async () => {
    const { calls, said, pick, row, sent } = rig();
    const a = pick("claude-go", "glm-5.4");
    expect(row()).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    await sent(1);
    calls[0].settle(new Error(REFUSAL));
    await a;
    expect(row().claude_profile).toBeUndefined();
    expect(row().model).toBe("opus");
    expect(said).toEqual(["Update codecast on this machine to change a session's Claude provider profile"]);
  });

  it("both refused: the row ends on what the server held before either", async () => {
    const { calls, pick, row, sent } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    await sent(2);
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([a, b]);
    expect(row().claude_profile).toBeUndefined();
    expect(row().model).toBe("opus");
  });

  it("the first refused and the second accepted: the second stays", async () => {
    const { calls, pick, row, sent } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    await sent(2);
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle();
    await Promise.all([a, b]);
    expect(row()).toMatchObject({ claude_profile: "claude-b", claude_profile_model: "m-b" });
  });

  it("the first accepted and the second refused: the row goes back to the first", async () => {
    const { calls, pick, row, sent } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-b", "m-b");
    await sent(2);
    calls[0].settle();
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([a, b]);
    expect(row()).toMatchObject({ claude_profile: "claude-a", claude_profile_model: "m-a", model: "m-a" });
  });

  // The second pick changes no field the first had not, so it holds no lock of
  // its own: the first one's refusal takes the paint back, and the row the
  // server pushes after accepting the second puts it there again.
  it("the same pick twice, the first refused and the second accepted: the server's row brings it back", async () => {
    const { calls, pick, row, sent } = rig();
    const a = pick("claude-a", "m-a");
    const b = pick("claude-a", "m-a");
    await sent(2);
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle();
    await Promise.all([a, b]);
    useInboxStore.getState().syncTable("sessions", [{ ...row(), claude_profile: "claude-a", claude_profile_model: "m-a", model: "m-a" }], { isDelta: true } as any);
    expect(row()).toMatchObject({ claude_profile: "claude-a", claude_profile_model: "m-a", model: "m-a" });
  });

  it("x then y then x again, all refused: the row ends where it started", async () => {
    const { calls, pick, row, sent } = rig();
    const x1 = pick("claude-a", "m-a");
    const y = pick("claude-b", "m-b");
    const x2 = pick("claude-a", "m-a");
    await sent(3);
    calls[0].settle(new Error(REFUSAL));
    calls[1].settle(new Error(REFUSAL));
    await Promise.all([x1, y]);
    expect(row()).toMatchObject({ claude_profile: "claude-a" });
    calls[2].settle(new Error(REFUSAL));
    await x2;
    expect(row().claude_profile).toBeUndefined();
    expect(row().model).toBe("opus");
  });
});

describe("what a failed pick says", () => {
  const rig = () => {
    seed(REAL);
    const said: string[] = [];
    const pick = () => commitClaudeProfilePick({ conversationId: REAL, next: { profile: "claude-a", model: "m-a" }, notify: (m) => said.push(m) });
    return { said, pick };
  };

  it("a failure that is not permanent says nothing: the outbox drives it again", async () => {
    const { said, pick } = rig();
    refuse = new Error("Network request failed");
    await pick();
    expect(said).toEqual([]);
  });

  it("a write the engine dropped is said as the plain failure, not its internal text", async () => {
    const { said, pick } = rig();
    refuse = new DispatchNotWiredError("convCommand", false);
    await pick();
    expect(said).toEqual(["Failed to switch profile"]);
  });

  it("a refusal is said once, in plain words, not as the raw server error", async () => {
    const { said, pick } = rig();
    refuse = new Error("[Request ID: x] Server Error Uncaught Error: Update codecast on this machine to change a session's Claude provider profile");
    await pick();
    expect(said).toEqual(["Update codecast on this machine to change a session's Claude provider profile"]);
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
