import { describe, expect, test } from "bun:test";
import { guessStart, sameStart, startComposeContext, startFromRow, startsRosterSig, teamOfProject, unsentStub, workspaceStartOptions } from "../sessionStarts";

const teams = [{ _id: "tLB", name: "Littlebird" }, { _id: "tCC", name: "Codecast" }, { _id: "tNone", name: "Empty" }];
const recentProjects = [
  { path: "/u/a/GitHub/littlebird", team_id: "tLB" },
  { path: "/u/a/GitHub/slack-bot", team_id: null },
  { path: "/u/a/code/codecast", team_id: "tCC" },
];
const roster = [{ local_project_roots: ["/u/a/GitHub/littlebird", "/u/a/code/codecast", "/u/a/GitHub/slack-bot"] }];

describe("workspaceStartOptions", () => {
  test("one start per workspace that has a folder, from its most recent one", () => {
    const opts = workspaceStartOptions({ teams, recentProjects, machineRoster: roster });
    expect(opts.map((o) => [o.name, o.start.project, o.saved])).toEqual([
      ["Littlebird", "/u/a/GitHub/littlebird", false],
      ["Codecast", "/u/a/code/codecast", false],
    ]);
  });

  test("a saved start is used as it is", () => {
    const saved = { tCC: { project: "/u/a/code/codecast", device: "studio", agent: "claude_code", model: "claude-opus", effort: "high" } };
    const cc = workspaceStartOptions({ teams, recentProjects, machineRoster: roster, clientState: { ui: { workspace_starts: saved } } }).find((o) => o.teamId === "tCC")!;
    expect(cc.saved).toBe(true);
    expect(cc.start).toEqual(saved.tCC);
  });

  test("a saved folder no machine holds falls back to the workspace's recent one, keeping the rest", () => {
    const saved = { tCC: { project: "/gone/codecast", agent: "codex" } };
    const cc = workspaceStartOptions({ teams, recentProjects, machineRoster: roster, clientState: { ui: { workspace_starts: saved } } }).find((o) => o.teamId === "tCC")!;
    expect(cc.start).toEqual({ project: "/u/a/code/codecast", agent: "codex" });
  });
});

describe("teamOfProject", () => {
  test("a folder's own tag, else its repo's on another machine", () => {
    expect(teamOfProject(recentProjects, "/u/a/code/codecast")).toBe("tCC");
    expect(teamOfProject(recentProjects, "/other/machine/littlebird")).toBe("tLB");
    expect(teamOfProject(recentProjects, "/u/a/GitHub/slack-bot")).toBeNull();
    expect(teamOfProject(recentProjects, undefined)).toBeNull();
  });
});

describe("guessStart", () => {
  const opts = workspaceStartOptions({ teams, recentProjects, machineRoster: roster });
  test("the one workspace a prompt names, by its name or its folder's", () => {
    expect(guessStart("the Codecast composer needs a start row", opts)).toBe("tCC");
    expect(guessStart("fix the leave banner in littlebird", opts)).toBe("tLB");
  });
  test("none or several named: no guess", () => {
    expect(guessStart("fix the leave banner", opts)).toBeNull();
    expect(guessStart("port littlebird's banner to codecast", opts)).toBeNull();
    expect(guessStart("", opts)).toBeNull();
  });
  test("whole words only", () => {
    expect(guessStart("see codecasting.md", opts)).toBeNull();
    expect(guessStart("open codecast.sh/inbox", opts)).toBe("tCC");
  });
  test("with one workspace there is nothing to choose between", () => {
    expect(guessStart("codecast", opts.slice(1))).toBeNull();
  });
});

describe("the pin", () => {
  test("a row matches a start only when every field does", () => {
    const row = { project_path: "/u/a/code/codecast", target_device_id: "studio", agent_type: "claude_code", model: "claude-opus", effort: null };
    expect(sameStart(startFromRow(row), { project: "/u/a/code/codecast", device: "studio", agent: "claude_code", model: "claude-opus" })).toBe(true);
    expect(sameStart(startFromRow({ ...row, effort: "high" }), { project: "/u/a/code/codecast", device: "studio", agent: "claude_code", model: "claude-opus" })).toBe(false);
    expect(sameStart(undefined, {})).toBe(false);
  });
});

describe("startComposeContext", () => {
  test("carries the folder and agent on the context and the rest as the launch", () => {
    expect(startComposeContext({ project: "/p", device: "d", agent: "codex", model: "m", effort: "high" })).toEqual({
      projectPath: "/p", gitRoot: "/p", agentType: "codex", launch: { deviceId: "d", model: "m", effort: "high" },
    });
  });
});

describe("unsentStub", () => {
  const REAL = "jx7000000000000000000000realsess";
  const state = (over: Record<string, unknown> = {}) => ({
    sessions: { stub: { _id: "stub", message_count: 0 }, [REAL]: { _id: REAL, message_count: 0 } } as Record<string, any>,
    pendingSessionCreates: {} as Record<string, unknown>,
    pendingMessages: {} as Record<string, unknown[]>,
    resolveLiveSessionId: (id: string) => id,
    ...over,
  });

  test("a local stub is a start's to move until its first send goes out", () => {
    expect(unsentStub(state(), "stub")?._id).toBe("stub");
    expect(unsentStub(state(), "gone")).toBeNull();
  });

  test("not once the create is in flight, a first message waits or failed under it, or the session exists", () => {
    expect(unsentStub(state({ pendingSessionCreates: { stub: Promise.resolve("x") } }), "stub")).toBeNull();
    expect(unsentStub(state({ pendingMessages: { stub: [{ _isFailed: true }] } }), "stub")).toBeNull();
    expect(unsentStub(state({ sessions: { stub: { _id: "stub", message_count: 1 } } }), "stub")).toBeNull();
    expect(unsentStub(state(), REAL)).toBeNull();
    // A view still holding the stub's id after the rekey reads the created row.
    expect(unsentStub(state({ resolveLiveSessionId: () => REAL }), "stub")).toBeNull();
  });
});

describe("startsRosterSig", () => {
  const machine = (over: Record<string, unknown> = {}) => ({ device_id: "studio", label: "Mac Studio", local_project_roots: ["/a"], last_seen: 1, online: true, ...over });

  test("a heartbeat leaves it alone; a machine's folders or name change it", () => {
    const sig = startsRosterSig([machine()]);
    expect(startsRosterSig([machine({ last_seen: 2, online: false })])).toBe(sig);
    expect(startsRosterSig([machine({ local_project_roots: ["/a", "/b"] })])).not.toBe(sig);
    expect(startsRosterSig([machine({ label: "Studio" })])).not.toBe(sig);
    expect(startsRosterSig(null)).toBe("");
  });
});
