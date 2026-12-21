import { describe, expect, test, beforeEach } from "bun:test";
import {
  loadWorkspaceRoster,
  otherWorkspacesWith,
  elsewhereHint,
  clearWorkspaceCache,
  matchTeam,
  resolveWorkspaceForRead,
  resolveWorkspaceForWrite,
  workspaceArgs,
  workspaceLabel,
  WorkspaceUnresolved,
  unknownTeamMessage,
  WORKSPACE_TTL_MS,
  type WorkspaceRoster, workspaceScope } from "./resolveWorkspace";

// The CLI used to answer "which workspace" in two places at once: pass --team
// through if given, else send nothing and let the server read
// users.active_team_id. The two disagreed — `cast chat new` with no --team put
// a channel in team Acme while the shell said codecast. One resolver, one
// canonical pointer, and a WRITE that refuses to guess.

const ACME = "t_acme";
const CODECAST = "t_codecast";

const roster = (over: Partial<WorkspaceRoster> = {}): WorkspaceRoster => ({
  teams: [
    { _id: ACME, name: "Acme" },
    { _id: CODECAST, name: "Codecast Labs" },
  ],
  activeTeamId: CODECAST,
  ...over,
});

beforeEach(clearWorkspaceCache);

describe("roster loading", () => {
  test("carries the canonical pointer, and an absent one means personal", async () => {
    const a = await loadWorkspaceRoster(async () => ({
      teams: [{ _id: ACME, name: "Acme" }], active_team_id: ACME,
    }));
    expect(a.activeTeamId).toBe(ACME);
    clearWorkspaceCache();
    const b = await loadWorkspaceRoster(async () => ({ teams: [], active_team_id: null }));
    expect(b.activeTeamId).toBeNull();
    expect(resolveWorkspaceForRead(b)).toEqual({ kind: "personal" });
  });

  test("one fetch per TTL, then refetched — a team switch in the web app must land", async () => {
    let calls = 0;
    const fetcher = async () => { calls++; return { teams: [], active_team_id: ACME }; };
    await loadWorkspaceRoster(fetcher, 1_000);
    await loadWorkspaceRoster(fetcher, 1_000 + WORKSPACE_TTL_MS - 1);
    expect(calls).toBe(1);
    await loadWorkspaceRoster(fetcher, 1_000 + WORKSPACE_TTL_MS + 1);
    expect(calls).toBe(2);
  });
});

describe("--team matching", () => {
  test("resolves by id, exact name, or the name as typed", () => {
    expect(matchTeam(roster(), ACME)?._id).toBe(ACME);
    expect(matchTeam(roster(), "Acme")?._id).toBe(ACME);
    expect(matchTeam(roster(), "acme")?._id).toBe(ACME);
    expect(matchTeam(roster(), "codecast-labs")?._id).toBe(CODECAST);
    expect(matchTeam(roster(), "Codecast  Labs")?._id).toBe(CODECAST);
    expect(matchTeam(roster(), "nope")).toBeNull();
  });
});

describe("READS may default", () => {
  test("no --team follows the canonical pointer, not the first team", () => {
    // teams[0] is Acme; the pointer says Codecast. The old CLI default was
    // teams[0], which is exactly the disagreement this replaces.
    expect(resolveWorkspaceForRead(roster())).toEqual({
      kind: "team", teamId: CODECAST, name: "Codecast Labs",
    });
  });

  test("inside a session, its own workspace wins over the pointer", () => {
    expect(resolveWorkspaceForRead(roster(), undefined, `team:${ACME}`)).toEqual({ kind: "team", teamId: ACME, name: "Acme" });
    // A personal session (~/.claude) reads personal, whatever team the person last looked at.
    expect(resolveWorkspaceForRead(roster(), undefined, "personal")).toEqual({ kind: "personal" });
    // --team still wins; an unknown team or no session falls back to the pointer.
    expect(resolveWorkspaceForRead(roster(), "Codecast Labs", `team:${ACME}`)).toMatchObject({ teamId: CODECAST });
    expect(resolveWorkspaceForRead(roster(), "Codecast Labs", "personal")).toMatchObject({ teamId: CODECAST });
    expect(resolveWorkspaceForRead(roster(), undefined, "team:k57someoneelsesteam000000000000")).toMatchObject({ teamId: CODECAST });
    expect(resolveWorkspaceForRead(roster(), undefined, null)).toMatchObject({ teamId: CODECAST });
  });

  test("an explicit --team wins over the pointer", () => {
    const ws = resolveWorkspaceForRead(roster(), "Acme");
    expect(ws.kind === "team" && ws.teamId).toBe(ACME);
  });

  test("no pointer at all reads the personal workspace, and sends no team", () => {
    const ws = resolveWorkspaceForRead(roster({ activeTeamId: null }));
    expect(ws).toEqual({ kind: "personal" });
    expect(workspaceArgs(ws)).toEqual({});
    expect(workspaceLabel(ws)).toBe("personal");
  });

  test("a read passes an unmatched team id through: the roster can lag a new membership", () => {
    const id = "k57a8b9c0d1e2f3g4h5j6k7m8n9p0q1r";
    expect(resolveWorkspaceForRead(roster(), id)).toEqual({ kind: "team", teamId: id });
  });

  test("a read names the real teams for an unmatched team name instead of sending it as an id", () => {
    // `cast teams members no-such-team` sent "no-such-team" as team_id and got
    // "Value does not match validator. Path: .team_id" back from the server.
    expect(() => resolveWorkspaceForRead(roster(), "no-such-team")).toThrow(WorkspaceUnresolved);
    expect(() => resolveWorkspaceForRead(roster(), "no-such-team")).toThrow(/No team matching "no-such-team"[\s\S]*Acme/);
  });
});

describe("WRITES must be explicit", () => {
  test("resolves the pointer and names the landing team", () => {
    const ws = resolveWorkspaceForWrite(roster(), undefined, { teamRequired: true });
    expect(ws).toEqual({ kind: "team", teamId: CODECAST, name: "Codecast Labs" });
    expect(workspaceArgs(ws)).toEqual({ team_id: CODECAST });
  });

  test("an unknown --team FAILS with the real choices instead of falling back", () => {
    try {
      resolveWorkspaceForWrite(roster(), "ghost", { teamRequired: true });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e).toBeInstanceOf(WorkspaceUnresolved);
      expect(e.message).toContain("ghost");
      expect(e.message).toContain("Acme");
      expect(e.message).toContain("Codecast Labs");
    }
  });

  test("no team and no pointer FAILS for a team-only write, listing the teams", () => {
    try {
      resolveWorkspaceForWrite(roster({ activeTeamId: null }), undefined, { teamRequired: true });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e).toBeInstanceOf(WorkspaceUnresolved);
      expect(e.message).toContain("--team");
      expect(e.message).toContain(ACME);
    }
  });

  test("a STALE pointer (membership lapsed) fails rather than writing into a team you left", () => {
    const stale = roster({ activeTeamId: "t_departed" });
    expect(() => resolveWorkspaceForWrite(stale, undefined, { teamRequired: true }))
      .toThrow(WorkspaceUnresolved);
  });

  test("a write that tolerates the personal workspace gets it when no team is active", () => {
    expect(resolveWorkspaceForWrite(roster({ activeTeamId: null }), undefined))
      .toEqual({ kind: "personal" });
  });

  test("with no teams at all the message says so instead of listing nothing", () => {
    try {
      resolveWorkspaceForWrite({ teams: [], activeTeamId: null }, undefined, { teamRequired: true });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e.message).toContain("not a member of any team");
    }
  });
});

describe("--team personal", () => {
  test("a read names the personal workspace while the pointer is a team, and sends no team", () => {
    for (const word of ["personal", "me", "Personal"]) {
      const ws = resolveWorkspaceForRead(roster(), word);
      expect(ws).toEqual({ kind: "personal" });
      expect(workspaceArgs(ws)).toEqual({});
    }
  });

  test("a real team named personal still wins", () => {
    const r = roster();
    r.teams.push({ _id: "teams_personal", name: "Personal" });
    expect(resolveWorkspaceForRead(r, "personal")).toEqual({ kind: "team", teamId: "teams_personal", name: "Personal" });
  });

  test("a write that tolerates the personal workspace gets it; a team-only write fails and lists the teams", () => {
    expect(resolveWorkspaceForWrite(roster(), "personal")).toEqual({ kind: "personal" });
    expect(() => resolveWorkspaceForWrite(roster(), "personal", { teamRequired: true })).toThrow(WorkspaceUnresolved);
  });

  test("the work routes get the workspace as a positive value", () => {
    expect(workspaceScope(resolveWorkspaceForRead(roster(), "personal"))).toEqual({ workspace: "personal" });
    const team = resolveWorkspaceForRead(roster(), roster().teams[0].name);
    expect(workspaceScope(team)).toEqual({ workspace: "team", team_id: roster().teams[0]._id });
  });

  test("an unknown team's message offers personal as a choice", () => {
    expect(unknownTeamMessage(roster(), "ghost")).toContain("personal  your own workspace");
  });
});

describe("a name that lives in another workspace", () => {
  const roster = { teams: [{ _id: "tU", name: "Acme" }, { _id: "tC", name: "Codecast" }, { _id: "tA", name: "Acme Labs" }], activeTeamId: "tU" };
  test("probes every other workspace and names the one that has it", async () => {
    const probed: string[] = [];
    const hits = await otherWorkspacesWith(roster, { kind: "team", teamId: "tU", name: "Acme" }, async (ws) => {
      probed.push(workspaceLabel(ws));
      if (ws.kind === "team" && ws.teamId === "tA") throw new Error("forbidden");
      return ws.kind === "team" && ws.teamId === "tC";
    });
    expect(probed.sort()).toEqual(["Acme Labs", "Codecast", "personal"]);
    expect(elsewhereHint('"@codecast-cmo"', hits)).toBe('"@codecast-cmo" is in Codecast: add --team Codecast');
  });
  test("quotes a name with spaces, and says nothing when no workspace has it", () => {
    expect(elsewhereHint("x", [{ kind: "team", teamId: "tA", name: "Acme Labs" }])).toBe('x is in Acme Labs: add --team "Acme Labs"');
    expect(elsewhereHint("x", [])).toBeNull();
  });
});
