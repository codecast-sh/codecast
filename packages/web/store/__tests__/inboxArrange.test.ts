import { describe, expect, it } from "bun:test";
import { computeVisualOrder, useInboxStore, type InboxSession } from "../inboxStore";
import { arrangeOfMode, modeOfArrange, resolveInboxArrange, resolveInboxOldestFirst, resolveNoProjectGrouping } from "../inboxArrange";
import type { InboxGroup, InboxSort, InboxViewMode } from "../clientPrefsTypes";
import { arrangeInbox } from "../../shortcuts/actions";

// Canonical inbox arrangement: the single Sort/Group picker offers one view
// mode (flat sorts Recent/Created with Newest/Oldest direction, or groupings
// Status/Priorities/Label/Plan/Project/Goal/Reports/Trigger/Machine/Browser
// in their own built-in order). Stored split pairs from earlier clients
// canonicalize to the view mode the picker names, and oldestFirst applies only
// to the two flat sorts.

const ME = "user_me";
const TEAM = { _id: "team_p", name: "Team", features: { priorities: true } };
const OFF_TEAM = { ...TEAM, features: { priorities: false } };
const ui = (extra: Record<string, unknown>) => ({ clientState: { ui: { active_team_id: TEAM._id, ...extra } }, teams: [TEAM] });

describe("resolving inbox view arrangement", () => {
  const modes: Array<[InboxViewMode, InboxGroup, InboxSort]> = [
    ["priorities", "status", "priority"],
    ["grouped", "status", "recent"],
    ["recent", "none", "recent"],
    ["time", "none", "created"],
    ["bucket", "bucket", "recent"],
    ["plan", "plan", "recent"],
    ["project", "project", "recent"],
    ["goal", "goal", "recent"],
    ["reports", "reports", "recent"],
    ["trigger", "trigger", "recent"],
    ["machine", "machine", "recent"],
    ["browser", "browser", "recent"],
  ];

  it("an account with only inbox_view_mode sees the pair that mode means", () => {
    for (const [mode, group, sort] of modes) {
      expect(resolveInboxArrange(ui({ inbox_view_mode: mode }))).toEqual({ group, sort, oldestFirst: false });
      expect(arrangeOfMode(mode)).toEqual({ group, sort });
    }
  });

  it("no pref at all opens on Status + Priority, or Status + Recent with Priorities off; the flat flag reads as None + Created", () => {
    expect(resolveInboxArrange(ui({}))).toMatchObject({ group: "status", sort: "priority" });
    expect(resolveInboxArrange({ ...ui({}), teams: [OFF_TEAM] })).toMatchObject({ group: "status", sort: "recent" });
    expect(resolveInboxArrange(ui({ inbox_flat_view: true }))).toMatchObject({ group: "none", sort: "created" });
  });

  it("stored split pairs from earlier clients canonicalize to the single view mode the picker names", () => {
    // None + Priority -> Sort Recent (none + recent)
    expect(resolveInboxArrange(ui({ inbox_group: "none", inbox_sort: "priority" }))).toEqual({ group: "none", sort: "recent", oldestFirst: false });
    // Status + Created -> Group Status (status + recent)
    expect(resolveInboxArrange(ui({ inbox_group: "status", inbox_sort: "created" }))).toEqual({ group: "status", sort: "recent", oldestFirst: false });
    // Project/Label + Created/Priority -> that grouping + recent
    expect(resolveInboxArrange(ui({ inbox_group: "project", inbox_sort: "created" }))).toEqual({ group: "project", sort: "recent", oldestFirst: false });
    expect(resolveInboxArrange(ui({ inbox_group: "bucket", inbox_sort: "priority" }))).toEqual({ group: "bucket", sort: "recent", oldestFirst: false });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "plan", inbox_group: "none", inbox_sort: "created", inbox_sort_oldest_first: true }))).toEqual({ group: "none", sort: "created", oldestFirst: true });
  });

  it("oldest-first applies only to the two flat sorts (Recent, Created) and never reverses a grouping", () => {
    expect(resolveInboxArrange(ui({ inbox_view_mode: "grouped", inbox_sort_oldest_first: true }))).toEqual({ group: "status", sort: "recent", oldestFirst: false });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "bucket", inbox_sort_oldest_first: true }))).toEqual({ group: "bucket", sort: "recent", oldestFirst: false });
    expect(resolveInboxArrange(ui({ inbox_group: "project", inbox_sort: "recent", inbox_sort_oldest_first: true }))).toEqual({ group: "project", sort: "recent", oldestFirst: false });
    expect(resolveInboxOldestFirst({ inbox_group: "project", inbox_sort: "recent", inbox_sort_oldest_first: true })).toBe(false);
    expect(resolveInboxArrange(ui({ inbox_view_mode: "recent", inbox_sort_oldest_first: true }))).toEqual({ group: "none", sort: "recent", oldestFirst: true });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "time", inbox_sort_oldest_first: true }))).toEqual({ group: "none", sort: "created", oldestFirst: true });
    expect(resolveInboxArrange(ui({ inbox_flat_view: true, inbox_sort_oldest_first: true }))).toEqual({ group: "none", sort: "created", oldestFirst: true });
  });

  it("picking Oldest first under Recent and then switching to Project, Label or Machine does not reverse groups", () => {
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_view_mode: "recent" } }, pending: {} } as any);
    useInboxStore.getState().setInboxOldestFirst(true);
    expect(resolveInboxArrange(useInboxStore.getState())).toEqual({ group: "none", sort: "recent", oldestFirst: true });
    for (const mode of ["project", "bucket", "machine", "grouped"] as const) {
      useInboxStore.getState().setInboxViewMode(mode);
      expect(resolveInboxArrange(useInboxStore.getState()).oldestFirst).toBe(false);
      expect(useInboxStore.getState().clientState.ui?.inbox_sort_oldest_first).toBe(false);
    }
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("a group or sort this bundle doesn't know (a newer client's) reads as unset", () => {
    expect(resolveInboxArrange(ui({ inbox_group: "folder", inbox_sort: "size" }))).toMatchObject({ group: "status", sort: "priority" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "folder", inbox_group: "folder" }))).toMatchObject({ group: "status", sort: "recent" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "time", inbox_group: "folder", inbox_sort: "size" }))).toMatchObject({ group: "none", sort: "created" });
    expect(resolveInboxArrange({ ...ui({ inbox_group: "folder" }), teams: [OFF_TEAM] })).toMatchObject({ group: "status", sort: "recent" });
  });

  it("Priority sort in a workspace with Priorities off reads as Recent", () => {
    expect(resolveInboxArrange({ ...ui({ inbox_view_mode: "priorities" }), teams: [OFF_TEAM] })).toMatchObject({ group: "status", sort: "recent" });
  });

  it("each pair maps back to the view mode older clients draw", () => {
    for (const [mode, group, sort] of modes) expect(modeOfArrange({ group, sort })).toBe(mode);
    expect(modeOfArrange({ group: "none", sort: "priority" })).toBe("recent");
    expect(modeOfArrange({ group: "status", sort: "created" })).toBe("grouped");
    expect(modeOfArrange({ group: "bucket", sort: "priority" })).toBe("bucket");
  });
});

describe("setting inbox view mode", () => {
  it("the palette's Sort and Group commands switch to that view mode", () => {
    useInboxStore.setState({ teams: [TEAM], showFavorites: true, clientState: { ui: { active_team_id: TEAM._id, inbox_group: "bucket", inbox_sort: "priority" } }, pending: {} } as any);
    const now = () => resolveInboxArrange(useInboxStore.getState());
    arrangeInbox("recent");
    expect(useInboxStore.getState().showFavorites).toBe(false);
    expect(now()).toMatchObject({ group: "none", sort: "recent" });
    arrangeInbox("time");
    expect(now()).toMatchObject({ group: "none", sort: "created" });
    arrangeInbox("grouped");
    expect(now()).toMatchObject({ group: "status", sort: "recent" });
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("setInboxViewMode writes canonical group, sort, direction and legacy view mode together", () => {
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_view_mode: "priorities" } }, pending: {} } as any);
    const cur = () => useInboxStore.getState().clientState.ui!;
    useInboxStore.getState().setInboxViewMode("recent");
    expect(cur()).toMatchObject({ inbox_group: "none", inbox_sort: "recent", inbox_view_mode: "recent", inbox_flat_view: true });
    useInboxStore.getState().setInboxViewMode("time");
    expect(cur()).toMatchObject({ inbox_group: "none", inbox_sort: "created", inbox_view_mode: "time", inbox_flat_view: true });
    useInboxStore.getState().setInboxViewMode("bucket");
    expect(cur()).toMatchObject({ inbox_group: "bucket", inbox_sort: "recent", inbox_view_mode: "bucket", inbox_flat_view: false, inbox_sort_oldest_first: false });
    useInboxStore.setState({ clientState: {} } as any);
  });
});

// Four sessions that every lens files together, chosen so recent, created and
// priority orders disagree: recent s1 s2 s3 s4; created s3 s1 s4 s2; priority
// s2 (#1) s4 (#2) s1 (#3), then unranked s3.
const cid = (t: string) => `${t}z${t.length}`.padEnd(32, "0");
const tagOf = (s: InboxSession) => (s.session_id ?? "").slice("session-".length);
const NOW = Date.now();
const MIN = 60_000;
const row = (id: string, updatedMinAgo: number, startedMinAgo: number, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: cid(id),
  session_id: `session-${id}`,
  updated_at: NOW - updatedMinAgo * MIN,
  agent_status_updated_at: NOW - updatedMinAgo * MIN,
  started_at: NOW - startedMinAgo * MIN,
  last_role_is_user: false,
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${id}`,
  user_id: ME,
  ...extra,
});
const priority = (id: string, rank: number) => ({
  _id: id, short_id: `pri-${id}`, title: id, status: "active", ai_rank: rank, person_pos: null, workspace: "team:team_p", last_active_at: 0, user_id: ME, mine: true, counts: { critical_done: 0, critical_total: 0 }, steps: [],
});
const shared = { owner_device_id: "m1", project_id: "pj1", active_plan: { _id: "plan1", short_id: "pl-1", title: "Plan" } } as Partial<InboxSession>;
const members = [
  row("s1", 1, 20, { ...shared, priority_id: "pC", message_count: 50 }),
  row("s2", 2, 40, { ...shared, priority_id: "pA" }),
  row("s3", 3, 10, { ...shared }),
  row("s4", 4, 30, { ...shared, priority_id: "pB" }),
];
const outsider = row("w1", 0, 5, { is_idle: false, agent_status: "working", last_heartbeat: NOW - 5_000, daemon_alive_until: NOW + 85_000, git_root: "/x/other", project_path: "/x/other" } as Partial<InboxSession>);
const rows = [...members, outsider];
const IDS = members.map((s) => s._id);

const state = (arrange: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  sessions: Object.fromEntries(rows.map((s) => [s._id, s])),
  sessionsWithQueuedMessages: new Set<string>(),
  activeProjectFilter: null,
  pendingMessages: {},
  currentSessionId: null,
  pendingSessionCreates: {},
  activeBucketFilter: null,
  bucketAssignments: Object.fromEntries(members.map((s, i) => [`a${i}`, { _id: `a${i}`, conversation_id: s._id, bucket_id: "L1", updated_at: 1 }])),
  buckets: { L1: { _id: "L1", name: "launch", created_at: 1, updated_at: 1 } },
  showFavorites: false,
  collapsedSections: {},
  recentFreezeOrder: null,
  currentUser: { _id: ME },
  priorities: { pA: priority("pA", 1), pB: priority("pB", 2), pC: priority("pC", 3) },
  machineRoster: [{ device_id: "m1" }],
  projects: { pj1: { _id: "pj1", title: "Launch" } },
  initiatives: { g1: { _id: "g1", title: "Goal", status: "active", project_ids: ["pj1"] } },
  tasks: {},
  plans: { plan1: { _id: "plan1", short_id: "pl-1", title: "Plan" } },
  browserTabs: Object.fromEntries(members.map((s, i) => [`t${i}`, { _id: `t${i}`, conversation_id: s._id, session_id: s.session_id, device_id: "m1", tabs: [], last_used_at: s.updated_at, reported_at: NOW }])),
  scheduleNavSets: { absorbed: new Set<string>(), triggerOrder: [{ key: "tr-1", ids: IDS }] },
  teams: [TEAM],
  clientState: { ui: { active_team_id: TEAM._id, ...arrange } },
  ...extra,
});
const order = (arrange: Record<string, unknown>, extra?: Record<string, unknown>) => computeVisualOrder(state(arrange, extra) as any);
const groupOrder = (arrange: Record<string, unknown>) => order(arrange).filter((s) => IDS.includes(s._id)).map(tagOf);

const RECENT = ["s1", "s2", "s3", "s4"];
const CREATED = ["s3", "s1", "s4", "s2"];
const PRIORITY = ["s2", "s4", "s1", "s3"];

describe("every picker view orders sessions consistently", () => {
  for (const mode of ["grouped", "bucket", "machine", "project", "goal", "browser", "trigger"] as const) {
    it(`${mode}: keeps its built-in order and ignores stale oldest_first or split sort prefs`, () => {
      const expected = mode === "grouped" ? [...RECENT].reverse() : RECENT;
      expect(groupOrder({ inbox_view_mode: mode })).toEqual(expected);
      expect(groupOrder({ inbox_view_mode: mode, inbox_sort_oldest_first: true })).toEqual(expected);
      expect(groupOrder({ inbox_group: mode === "grouped" ? "status" : mode, inbox_sort: "created", inbox_sort_oldest_first: true })).toEqual(expected);
    });
  }

  it("priorities: orders status sections by priority rank", () => {
    expect(groupOrder({ inbox_view_mode: "priorities" })).toEqual(PRIORITY);
    expect(groupOrder({ inbox_group: "status", inbox_sort: "priority" })).toEqual(PRIORITY);
  });

  it("plan: the plan's lead thread opens the group", () => {
    expect(groupOrder({ inbox_view_mode: "plan" })).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("reports: a role's group opens with its standing session", () => {
    const role = { _id: "role1", name: "Ops", status: "active", reports_to: { kind: "user", user_id: ME }, standing: { conversation_id: members[3]._id } };
    const extra = {
      orgTree: { roles: [role], people: [], workspace: { kind: "team", id: TEAM._id } },
      sessions: Object.fromEntries(rows.map((s) => [s._id, IDS.includes(s._id) ? { ...s, org_role_id: "role1" } : s])),
    };
    expect(order({ inbox_view_mode: "reports" }, extra).filter((s) => IDS.includes(s._id)).map(tagOf)).toEqual(["s4", "s1", "s2", "s3"]);
  });

  it("Recent and Created are flat lists in either direction, and legacy None + Priority reads as Recent", () => {
    expect(order({ inbox_view_mode: "recent" }).map(tagOf)).toEqual(["w1", ...RECENT]);
    expect(order({ inbox_view_mode: "recent", inbox_sort_oldest_first: true }).map(tagOf)).toEqual([...RECENT].reverse().concat("w1"));
    expect(order({ inbox_group: "none", inbox_sort: "priority" }).map(tagOf)).toEqual(["w1", ...RECENT]);
    expect(order({ inbox_view_mode: "time" }).map(tagOf)).toEqual(["w1", ...CREATED]);
    expect(order({ inbox_view_mode: "time", inbox_sort_oldest_first: true }).map(tagOf)).toEqual([...CREATED].reverse().concat("w1"));
  });

  it("a deferred session sinks to the end of its section in grouped and priorities views", () => {
    const deferred = (id: string, at: number) => ({ ...rows.find((s) => tagOf(s) === id)!, is_deferred: true, inbox_deferred_at: at });
    const extra = { sessions: Object.fromEntries(rows.map((s) => [s._id, s])) as Record<string, InboxSession> };
    for (const d of [deferred("s2", NOW - 2 * MIN), deferred("s4", NOW - MIN)]) extra.sessions[d._id] = d;
    for (const mode of ["grouped", "priorities"] as const) {
      expect(order({ inbox_view_mode: mode }, extra).filter((s) => IDS.includes(s._id)).map(tagOf).slice(-2)).toEqual(["s2", "s4"]);
    }
  });

  it("priorities orders inside each status section and never moves a session across sections", () => {
    const sections = (o: InboxSession[]) => o.map((s) => (s._id === outsider._id ? "working" : "idle"));
    expect(sections(order({ inbox_view_mode: "priorities" }))).toEqual(sections(order({ inbox_view_mode: "grouped" })));
  });
});

describe("the Project view's sessions with no project", () => {
  it("the setter writes the pref beside the view, and the resolver reads it back", () => {
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_view_mode: "project" } }, pending: {} } as any);
    const cur = () => useInboxStore.getState().clientState.ui!;
    expect(resolveNoProjectGrouping(cur())).toBe("folder");
    useInboxStore.getState().setInboxNoProject("together");
    expect(cur()).toMatchObject({ inbox_no_project: "together", inbox_view_mode: "project" });
    expect(resolveNoProjectGrouping(cur())).toBe("together");
    useInboxStore.getState().setInboxNoProject("folder");
    expect(resolveNoProjectGrouping(cur())).toBe("folder");
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("the keyboard walk follows the pref: folders by size, or one other group among the projects", () => {
    const loose = [row("x1", 6, 60, { git_root: "/x/a", project_path: "/x/a" }), row("x2", 7, 70, { git_root: "/x/b", project_path: "/x/b" }), row("x3", 8, 80, { git_root: "/x/b", project_path: "/x/b" })];
    const extra = { sessions: Object.fromEntries([...members, ...loose].map((s) => [s._id, s])) };
    const walk = (arrange: Record<string, unknown>) => order({ inbox_view_mode: "project", ...arrange }, extra).map(tagOf);
    const byFolder = ["s1", "s2", "s3", "s4", "x2", "x3", "x1"];
    expect(walk({})).toEqual(byFolder);
    expect(walk({ inbox_no_project: "folder" })).toEqual(byFolder);
    expect(walk({ inbox_no_project: "together" })).toEqual(["s1", "s2", "s3", "s4", "x1", "x2", "x3"]);
    // A leftover oldest_first flag from a flat sort does not reverse Project groups.
    expect(walk({ inbox_no_project: "together", inbox_sort_oldest_first: true })).toEqual(["s1", "s2", "s3", "s4", "x1", "x2", "x3"]);
    // The pref belongs to the Project view: another lens keeps its folder tier.
    expect(order({ inbox_view_mode: "goal", inbox_no_project: "together" }, extra).map(tagOf)).toEqual(order({ inbox_view_mode: "goal" }, extra).map(tagOf));
  });
});
