import { describe, expect, test } from "bun:test";
import { groupSessionsForOrgLens, type OrgLensSources } from "../orgLens";
import { resolveNoProjectGrouping } from "../inboxArrange";
import type { InboxSession } from "../inboxStore";

// The Project view's sessions with no project: split by repo folder (the
// default, and what an unset or unknown pref reads as) or together in one
// "other" group that is ordered like every other project group.
const row = (id: string, path: string, extra: Partial<InboxSession> = {}) =>
  ({ _id: id, session_id: id, title: id, user_id: "u", updated_at: 1, message_count: 1, agent_type: "claude_code", project_path: path, git_root: path, ...extra }) as InboxSession;

const filed = [row("p1", "/x/repo", { project_id: "pjA" }), row("p2", "/x/repo", { project_id: "pjB" }), row("p3", "/x/repo", { project_id: "pjB" })];
const loose = [row("a1", "/x/alpha"), row("a2", "/x/alpha"), row("a3", "/x/alpha"), row("a4", "/x/alpha"), row("b1", "/x/beta"), row("n1", "")];
const all = [...filed, ...loose];
const src = (): OrgLensSources => ({
  tasks: {}, plans: {}, initiatives: {}, roles: [], people: [], meId: null,
  projects: { pjA: { _id: "pjA", title: "Alpha project" }, pjB: { _id: "pjB", title: "Beta project" } },
  sessions: Object.fromEntries(all.map((s) => [s._id, s])),
});
const ids = (g: Array<{ items: InboxSession[] }>) => g.map((x) => x.items.map((s) => s._id));

describe("resolveNoProjectGrouping", () => {
  test("folder when unset, missing or unknown; together only when written", () => {
    expect(resolveNoProjectGrouping(undefined)).toBe("folder");
    expect(resolveNoProjectGrouping({})).toBe("folder");
    expect(resolveNoProjectGrouping({ inbox_no_project: "folder" })).toBe("folder");
    expect(resolveNoProjectGrouping({ inbox_no_project: "together" })).toBe("together");
    expect(resolveNoProjectGrouping({ inbox_no_project: "somethingnew" as never })).toBe("folder");
  });
});

describe("Project view, sessions with no project", () => {
  test("by folder is the default and today's shape: folders by size, other last", () => {
    const base = groupSessionsForOrgLens("project", all, src());
    expect(groupSessionsForOrgLens("project", all, src(), "folder")).toEqual(base);
    expect(base.groups.map((g) => g.label)).toEqual(["Beta project", "Alpha project"]);
    expect(base.projectGroups.map((g) => g.name)).toEqual(["alpha", "beta", "other"]);
    expect(ids(base.projectGroups)).toEqual([["a1", "a2", "a3", "a4"], ["b1"], ["n1"]]);
  });

  test("together holds every unfiled session in one other group and leaves no folder tier", () => {
    const { groups, projectGroups } = groupSessionsForOrgLens("project", all, src(), "together");
    expect(projectGroups).toEqual([]);
    const other = groups.find((g) => g.key === "other")!;
    expect(other.label).toBe("other");
    expect(other.items.map((s) => s._id).sort()).toEqual(["a1", "a2", "a3", "a4", "b1", "n1"]);
  });

  test("other is ordered among the project groups by size then label, not pinned last", () => {
    const { groups } = groupSessionsForOrgLens("project", all, src(), "together");
    expect(groups.map((g) => g.label)).toEqual(["other", "Beta project", "Alpha project"]);
    const few = all.filter((s) => !["a2", "a3", "a4", "n1"].includes(s._id));
    const small = groupSessionsForOrgLens("project", few, { ...src(), sessions: Object.fromEntries(few.map((s) => [s._id, s])) }, "together");
    expect(small.groups.map((g) => g.label)).toEqual(["Beta project", "other", "Alpha project"]);
  });

  test("the group's own rows keep the pin-then-activity order", () => {
    const rows = [row("old", "/x/alpha", { updated_at: 1 }), row("new", "/x/beta", { updated_at: 9 }), row("pin", "/x/gamma", { updated_at: 2, is_pinned: true })];
    const { groups } = groupSessionsForOrgLens("project", rows, { ...src(), sessions: {} }, "together");
    expect(ids(groups)).toEqual([["pin", "new", "old"]]);
  });

  test("nothing to gather: no other group appears", () => {
    const { groups, projectGroups } = groupSessionsForOrgLens("project", filed, src(), "together");
    expect(groups.map((g) => g.key)).toEqual(["project:pjB", "project:pjA"]);
    expect(projectGroups).toEqual([]);
  });

  test("the other lenses keep their folder tier whatever the pref says", () => {
    for (const mode of ["goal", "reports"] as const) {
      expect(groupSessionsForOrgLens(mode, all, src(), "together")).toEqual(groupSessionsForOrgLens(mode, all, src()));
    }
  });
});
