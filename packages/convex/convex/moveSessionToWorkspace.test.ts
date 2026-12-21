// The session menu's "Move to workspace" (dispatch moveSessionToWorkspace): the
// owner moves a session into one of their teams or into Personal, the server
// refuses everyone and everything else, and the choice survives the path
// restamps that otherwise re-derive a session's team from its folder.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { dispatch } from "./dispatch";
import { buildPathRestampUpdate, type DirectoryMapping } from "./privacy";

const JAMIE = "u".repeat(31) + "j";
const SAM = "u".repeat(31) + "s";
const CONV = "c".repeat(32);
const LIBRARY = "t".repeat(31) + "l";
const UNION = "t".repeat(31) + "u";
const STRANGERS = "t".repeat(31) + "x";

function world(conv: Record<string, unknown> = {}, opts: { teamOwned?: boolean } = {}) {
  const db = makeFakeDb({
    users: [{ _id: JAMIE, name: "Jamie" }, { _id: SAM, name: "Sam" }],
    teams: [
      { _id: LIBRARY, name: "Society Library", invite_code: "L", created_at: 1 },
      { _id: UNION, name: "Union", invite_code: "U", created_at: 1 },
      { _id: STRANGERS, name: "Strangers", invite_code: "X", created_at: 1 },
    ],
    team_memberships: [
      { _id: "m1", team_id: LIBRARY, user_id: JAMIE, role: "admin", visibility: "full" },
      { _id: "m2", team_id: UNION, user_id: JAMIE, role: "member", visibility: "full" },
      { _id: "m3", team_id: LIBRARY, user_id: SAM, role: "member", visibility: "full" },
    ],
    conversations: [{
      _id: CONV, _creationTime: 1, short_id: "jx7move", session_id: "sess", user_id: JAMIE, title: "Tool milestones",
      status: "active", agent_type: "claude_code", updated_at: 1, project_path: "/Users/jamie/.claude",
      is_private: true, team_visibility: "private", ...conv,
      ...(opts.teamOwned ? { team_owner_team_id: conv.team_id } : {}),
    }],
    session_team_owners: opts.teamOwned ? [{ _id: "sto", conversation_id: CONV, team_id: conv.team_id }] : [],
    session_owners: [],
    session_viewer_triage: [],
    tasks: [], docs: [], plans: [], workflow_runs: [], projects: [],
    org_roles: [], authority_events: [], directory_team_mappings: [], change_log: [], local_view_heads: [],
  });
  const scheduled: any[] = [];
  const ctxAs = (userId: string): any => ({
    db,
    auth: { getUserIdentity: async () => ({ subject: `${userId}|session`, tokenIdentifier: "t" }) },
    scheduler: { runAfter: async (_ms: number, _fn: unknown, args: any) => { scheduled.push(args); } },
    runMutation: async () => undefined,
    runQuery: async () => undefined,
  });
  const move = (teamId: string | null, as = JAMIE) =>
    (dispatch as any)._handler(ctxAs(as), { action: "moveSessionToWorkspace", args: [CONV, teamId] });
  const cascades = () => scheduled.filter((a) => a?.parent_id === CONV && a?.depth === 0);
  return { db, move, cascades, conv: () => db._tables.conversations.find((c: any) => c._id === CONV) };
}

describe("Move to workspace", () => {
  test("a Personal session moves into one of the owner's teams, shared with exactly that team", async () => {
    const w = world();
    await w.move(LIBRARY);
    expect(w.conv()).toMatchObject({ is_private: false, team_id: LIBRARY });
    expect(w.conv().team_visibility).toBeUndefined();
    expect(w.conv().auto_shared).toBeUndefined();
  });

  test("a team session moves to another of the owner's teams and keeps the level the owner set", async () => {
    const w = world({ is_private: false, team_id: LIBRARY, team_visibility: "summary", auto_shared: true });
    await w.move(UNION);
    expect(w.conv()).toMatchObject({ is_private: false, team_id: UNION, team_visibility: "summary" });
    expect(w.conv().auto_shared).toBeUndefined();
  });

  test("moving to Personal locks it private", async () => {
    const w = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined, auto_shared: true });
    await w.move(null);
    expect(w.conv()).toMatchObject({ is_private: true, team_visibility: "private" });
  });

  test("refuses a team the owner is not a member of", async () => {
    const w = world();
    await expect(w.move(STRANGERS)).rejects.toThrow(/not a member/i);
    expect(w.conv()).toMatchObject({ is_private: true, team_visibility: "private" });
  });

  test("refuses anyone but the owner", async () => {
    const w = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined });
    await expect(w.move(null, SAM)).rejects.toThrow(/unauthorized/i);
    expect(w.conv()).toMatchObject({ is_private: false, team_id: LIBRARY });
  });

  test("a team-owned session neither leaves its team nor goes Personal", async () => {
    const w = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined }, { teamOwned: true });
    await expect(w.move(UNION)).rejects.toThrow(/team session/i);
    await expect(w.move(null)).rejects.toThrow(/team session/i);
    expect(w.conv()).toMatchObject({ is_private: false, team_id: LIBRARY });
  });

  test("leaving a team takes its workers and subagents out of it; joining one leaves them where they are", async () => {
    const toPersonal = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined });
    await toPersonal.move(null);
    expect(toPersonal.cascades()).toHaveLength(1);

    const toOther = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined });
    await toOther.move(UNION);
    expect(toOther.cascades()).toHaveLength(1);

    const intoTeam = world();
    await intoTeam.move(LIBRARY);
    expect(intoTeam.cascades()).toHaveLength(0);

    const sameTeam = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined });
    await sameTeam.move(LIBRARY);
    expect(sameTeam.cascades()).toHaveLength(0);
  });

  test("the move survives a path restamp under a folder rule that names another team", async () => {
    const rule: DirectoryMapping[] = [{ path_prefix: "/Users/jamie/code", team_id: UNION, auto_share: true } as any];
    const toTeam = world();
    await toTeam.move(LIBRARY);
    expect(buildPathRestampUpdate(toTeam.conv(), rule, "/Users/jamie/code/repo")).toBeNull();

    const toPersonal = world({ is_private: false, team_id: LIBRARY, team_visibility: undefined, auto_shared: true });
    await toPersonal.move(null);
    expect(buildPathRestampUpdate(toPersonal.conv(), rule, "/Users/jamie/code/repo")).toBeNull();
  });
});
