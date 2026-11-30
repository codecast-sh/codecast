import { describe, expect, it } from "bun:test";
import { sessionWorkspaceOf, workspaceChoices } from "../sessionWorkspace";

const ME = "me";
const LIB = "l".repeat(32);
const UNION = "u".repeat(32);
const teams = [{ _id: UNION, name: "Union" }, { _id: LIB, name: "Society Library" }];

describe("sessionWorkspaceOf", () => {
  it("is the team a session is shared with, else Personal", () => {
    expect(sessionWorkspaceOf({ is_private: false, team_id: LIB })).toBe(LIB);
    expect(sessionWorkspaceOf({ is_private: true, team_id: LIB })).toBeNull();
    expect(sessionWorkspaceOf({ is_private: true, team_visibility: "private", team_id: LIB })).toBeNull();
    // The server's rule: an unset is_private is shared, and a private session at a summary level still shows in its team.
    expect(sessionWorkspaceOf({ team_id: LIB })).toBe(LIB);
    expect(sessionWorkspaceOf({ is_private: true, team_visibility: "summary", team_id: LIB })).toBe(LIB);
    expect(sessionWorkspaceOf({ is_private: false })).toBeNull();
    expect(sessionWorkspaceOf({})).toBeNull();
  });
});

describe("workspaceChoices", () => {
  it("lists Personal, then the viewer's teams by name, the current one marked", () => {
    expect(workspaceChoices({ user_id: ME, is_private: false, team_id: LIB }, teams, ME)).toEqual([
      { teamId: null, name: "Personal", current: false },
      { teamId: LIB, name: "Society Library", current: true },
      { teamId: UNION, name: "Union", current: false },
    ]);
    expect(workspaceChoices({ user_id: ME, is_private: true, team_id: LIB }, teams, ME)?.[0]).toEqual({ teamId: null, name: "Personal", current: true });
  });

  it("reads teams kept as a record too", () => {
    expect(workspaceChoices({ user_id: ME, is_private: true }, { [LIB]: teams[1] }, ME)?.map((c) => c.name)).toEqual(["Personal", "Society Library"]);
  });

  it("offers nothing on a team-owned session, and no team still being created", () => {
    expect(workspaceChoices({ user_id: ME, is_private: false, team_id: LIB, team_session: true }, teams, ME)).toBeNull();
    expect(workspaceChoices({ user_id: ME, is_private: true }, [...teams, { _id: "stub-abc123", name: "New team" }], ME)?.map((c) => c.name))
      .toEqual(["Personal", "Society Library", "Union"]);
  });

  it("offers nothing on a session the viewer does not own", () => {
    expect(workspaceChoices({ user_id: "sam", is_private: false, team_id: LIB }, teams, ME)).toBeNull();
    expect(workspaceChoices({ user_id: ME }, teams, null)).toBeNull();
  });
});
