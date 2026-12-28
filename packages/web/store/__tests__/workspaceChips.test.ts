import { describe, expect, it } from "bun:test";
import { chipFilterOpts, chipMatchesSession, computeChipCounts, type InboxSession } from "../inboxStore";
import { projectAxisLabel, projectAxisNoun, workspaceChipKeyOf, workspaceChipName, workspaceMenuKeys } from "../workProjects";

// Workspaces as an inbox filter: a session answers to `ws:team:<id>` (its
// team_id) or `ws:user:<id>` (routed to no team) on the folder chip axis, so
// "only Union" and "everything but personal" are the folder chip's include
// and exclude.

const row = (id: string, extra: Partial<InboxSession> = {}): InboxSession =>
  ({ _id: id.padEnd(32, "x"), session_id: id, updated_at: 1, user_id: "me", project_path: "/Users/me/src/app", git_root: "/Users/me/src/app", ...extra }) as InboxSession;

const u1 = row("u1", { team_id: "union" });
const u2 = row("u2", { team_id: "union" });
const c1 = row("c1", { team_id: "codecast" });
const p1 = row("p1", { team_id: null });
const all = [u1, u2, c1, p1];
const UNION = "ws:team:union";
const PERSONAL = "ws:user:me";

const visible = (filter: string, exclude = false) =>
  all
    .filter((s) => chipMatchesSession(s, chipFilterOpts({ activeProjectFilter: filter, projectFilterExclude: exclude }, {})))
    .map((s) => s.session_id);

describe("workspace chips", () => {
  it("keys a session by its team, else by its owner's personal workspace", () => {
    expect(workspaceChipKeyOf(u1)).toBe(UNION);
    expect(workspaceChipKeyOf(p1)).toBe(PERSONAL);
    // A teammate's session handed to the viewer is in the viewer's personal workspace.
    expect(workspaceChipKeyOf({ team_id: null, user_id: "ashot", owner_user_id: "me" })).toBe(PERSONAL);
    expect(workspaceChipKeyOf({ team_id: null, user_id: "" })).toBeNull();
  });

  it("count per workspace, biggest first, apart from folders", () => {
    const { projectCounts, workspaceCounts } = computeChipCounts(all, {});
    expect(workspaceCounts).toEqual([[UNION, 2], ["ws:team:codecast", 1], [PERSONAL, 1]]);
    expect(projectCounts.every(([k]) => projectAxisNoun(k) === "folder")).toBe(true);
  });

  it("the menu lists every workspace the viewer is in, the ones without sessions last", () => {
    const teams = [{ _id: "empty" }, { _id: "union" }, { _id: "codecast" }];
    const { workspaceCounts } = computeChipCounts([u1, u2, c1], {});
    expect(workspaceMenuKeys(workspaceCounts, teams, "me", [])).toEqual([UNION, "ws:team:codecast", "ws:team:empty", PERSONAL]);
    expect(workspaceMenuKeys([], teams, "me", [])).toEqual(["ws:team:empty", UNION, "ws:team:codecast", PERSONAL]);
    // Only Personal: nothing to choose between, unless it is in the filter.
    expect(workspaceMenuKeys([[PERSONAL, 4]], [], "me", [])).toEqual([]);
    expect(workspaceMenuKeys([[PERSONAL, 4]], [], "me", [{ id: PERSONAL }])).toEqual([PERSONAL]);
    expect(workspaceMenuKeys([[PERSONAL, 4]], null, "me", [{ id: "codecast" }])).toEqual([]);
  });

  it("include shows only that workspace's sessions; exclude hides them", () => {
    expect(visible(UNION)).toEqual(["u1", "u2"]);
    expect(visible(PERSONAL)).toEqual(["p1"]);
    expect(visible(PERSONAL, true)).toEqual(["u1", "u2", "c1"]);
  });

  it("a session moved to Personal keeps its team_id as routing but sits in Personal", () => {
    // What "Move to workspace → Personal" writes: the team stays stamped, the sharing goes private.
    const moved = row("m1", { team_id: "union", is_private: true, team_visibility: "private" });
    expect(workspaceChipKeyOf(moved)).toBe(PERSONAL);
    expect(chipMatchesSession(moved, chipFilterOpts({ activeProjectFilter: PERSONAL, projectFilterExclude: true }, {}))).toBe(false);
    expect(chipMatchesSession(moved, chipFilterOpts({ activeProjectFilter: UNION }, {}))).toBe(false);
  });

  it("names a workspace key by its team, or Personal for the viewer's own", () => {
    const teams = [{ _id: "union", name: "Union" }];
    expect(projectAxisNoun(UNION)).toBe("workspace");
    expect(workspaceChipName(UNION, teams, "me")).toBe("Union");
    expect(workspaceChipName(PERSONAL, teams, "me")).toBe("Personal");
    expect(workspaceChipName("ws:user:other", teams, "me")).toBe("Teammate's personal");
    expect(workspaceChipName("ws:user:other", teams, "me", { x: { user_id: "other", author_name: "Ashot Petrosian" } })).toBe("Ashot's personal");
    expect(projectAxisLabel(UNION, {}, () => undefined, (k) => workspaceChipName(k, teams, "me"))).toBe("Union");
  });
});
