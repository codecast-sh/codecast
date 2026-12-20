import { describe, expect, it } from "bun:test";
import { computeVisualOrder, useInboxStore, type InboxSession } from "../inboxStore";
import { arrangeOfMode, inboxArrangeOptions, modeOfArrange, resolveInboxArrange, resolveNoProjectGrouping } from "../inboxArrange";
import type { InboxGroup, InboxSort, InboxViewMode } from "../clientPrefsTypes";
import { arrangeInboxAxis } from "../../shortcuts/actions";

// Group and Sort: two synced prefs, read with a fallback to the legacy
// inbox_view_mode, and every grouping orders its sessions by the chosen sort.
// computeVisualOrder is the order Ctrl+J/K walks, built from the same placement
// the panel draws.

const ME = "user_me";
const TEAM = { _id: "team_p", name: "Team", features: { priorities: true } };
const OFF_TEAM = { ...TEAM, features: { priorities: false } };
const ui = (extra: Record<string, unknown>) => ({ clientState: { ui: { active_team_id: TEAM._id, ...extra } }, teams: [TEAM] });

describe("resolving Group and Sort", () => {
  const legacy: Array<[InboxViewMode, InboxGroup, InboxSort]> = [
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

  it("an account with only the legacy mode sees the pair that mode meant", () => {
    for (const [mode, group, sort] of legacy) {
      expect(resolveInboxArrange(ui({ inbox_view_mode: mode }))).toEqual({ group, sort, oldestFirst: false });
      expect(arrangeOfMode(mode)).toEqual({ group, sort });
    }
  });

  it("no pref at all opens on Status + Priority, or Status + Recent with Priorities off; the flat flag reads as None + Created", () => {
    expect(resolveInboxArrange(ui({}))).toMatchObject({ group: "status", sort: "priority" });
    expect(resolveInboxArrange({ ...ui({}), teams: [OFF_TEAM] })).toMatchObject({ group: "status", sort: "recent" });
    expect(resolveInboxArrange(ui({ inbox_flat_view: true }))).toMatchObject({ group: "none", sort: "created" });
  });

  it("the new prefs win field by field over the legacy mode", () => {
    expect(resolveInboxArrange(ui({ inbox_view_mode: "time", inbox_group: "bucket" }))).toMatchObject({ group: "bucket", sort: "created" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "plan", inbox_sort: "priority" }))).toMatchObject({ group: "plan", sort: "priority" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "plan", inbox_group: "none", inbox_sort: "created", inbox_sort_oldest_first: true }))).toEqual({ group: "none", sort: "created", oldestFirst: true });
  });

  it("a legacy grouped account's leftover oldest-first flag stays off until a pair is chosen", () => {
    // Main applied the flag in flat views only; a grouped account that once tried it keeps its sections newest first.
    expect(resolveInboxArrange(ui({ inbox_view_mode: "grouped", inbox_sort_oldest_first: true }))).toEqual({ group: "status", sort: "recent", oldestFirst: false });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "bucket", inbox_sort_oldest_first: true })).oldestFirst).toBe(false);
    expect(resolveInboxArrange(ui({ inbox_view_mode: "time", inbox_sort_oldest_first: true })).oldestFirst).toBe(true);
    expect(resolveInboxArrange(ui({ inbox_flat_view: true, inbox_sort_oldest_first: true })).oldestFirst).toBe(true);
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_view_mode: "grouped", inbox_sort_oldest_first: true } }, pending: {} } as any);
    useInboxStore.getState().setInboxGroup("bucket");
    expect(resolveInboxArrange(useInboxStore.getState()).oldestFirst).toBe(false);
    useInboxStore.getState().setInboxOldestFirst(true);
    expect(resolveInboxArrange(useInboxStore.getState())).toMatchObject({ group: "bucket", oldestFirst: true });
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("a group or sort this bundle doesn't know (a newer client's) reads as unset", () => {
    expect(resolveInboxArrange(ui({ inbox_group: "folder", inbox_sort: "size" }))).toMatchObject({ group: "status", sort: "priority" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "folder", inbox_group: "folder" }))).toMatchObject({ group: "status", sort: "recent" });
    expect(resolveInboxArrange(ui({ inbox_view_mode: "time", inbox_group: "folder", inbox_sort: "size" }))).toMatchObject({ group: "none", sort: "created" });
    expect(resolveInboxArrange({ ...ui({ inbox_group: "folder" }), teams: [OFF_TEAM] })).toMatchObject({ group: "status", sort: "recent" });
  });

  it("Priority sort in a workspace with Priorities off reads as Recent", () => {
    expect(resolveInboxArrange({ ...ui({ inbox_group: "machine", inbox_sort: "priority" }), teams: [OFF_TEAM] })).toMatchObject({ group: "machine", sort: "recent" });
  });

  it("each pair maps back to the structure older clients draw", () => {
    for (const [mode, group, sort] of legacy) expect(modeOfArrange({ group, sort })).toBe(mode);
    expect(modeOfArrange({ group: "none", sort: "priority" })).toBe("recent");
    expect(modeOfArrange({ group: "status", sort: "created" })).toBe("grouped");
    expect(modeOfArrange({ group: "bucket", sort: "priority" })).toBe("bucket");
  });

  it("offers None, Status and each available lens, and Priority only while the workspace has it", () => {
    const base = { hasPriorities: true, hasLabels: true, hasPlans: false, orgLenses: ["project" as const], hasTriggers: false, hasMachines: true, hasBrowser: false };
    expect(inboxArrangeOptions(base)).toEqual({ groups: ["none", "status", "bucket", "project", "machine"], sorts: ["recent", "created", "priority"] });
    expect(inboxArrangeOptions({ ...base, hasPriorities: false, hasLabels: false }).sorts).toEqual(["recent", "created"]);
  });
});

describe("setting Group and Sort", () => {
  it("the palette's Sort and Group commands each change only their own axis", () => {
    useInboxStore.setState({ teams: [TEAM], showFavorites: false, clientState: { ui: { active_team_id: TEAM._id, inbox_group: "bucket", inbox_sort: "priority" } }, pending: {} } as any);
    const now = () => resolveInboxArrange(useInboxStore.getState());
    arrangeInboxAxis({ sort: "recent" });
    expect(now()).toMatchObject({ group: "bucket", sort: "recent" });
    arrangeInboxAxis({ sort: "created" });
    expect(now()).toMatchObject({ group: "bucket", sort: "created" });
    useInboxStore.getState().setInboxSort("priority");
    arrangeInboxAxis({ group: "status" });
    expect(now()).toMatchObject({ group: "status", sort: "priority" });
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("each setter keeps the other field as stored and writes the legacy mode older clients read", () => {
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_view_mode: "priorities" } }, pending: {} } as any);
    const ui = () => useInboxStore.getState().clientState.ui!;
    useInboxStore.getState().setInboxGroup("none");
    expect(ui()).toMatchObject({ inbox_group: "none", inbox_sort: "priority", inbox_view_mode: "recent", inbox_flat_view: true });
    useInboxStore.getState().setInboxSort("created");
    expect(ui()).toMatchObject({ inbox_group: "none", inbox_sort: "created", inbox_view_mode: "time" });
    useInboxStore.getState().setInboxViewMode("bucket");
    expect(ui()).toMatchObject({ inbox_group: "bucket", inbox_sort: "recent", inbox_view_mode: "bucket", inbox_flat_view: false });
    useInboxStore.setState({ clientState: {} } as any);
  });
});

// Four sessions that every lens files together, chosen so the three sorts
// disagree: by recent activity s1 s2 s3 s4; by creation s3 s1 s4 s2; by
// priority rank s2 (#1) s4 (#2) s1 (#3), then the unranked s3.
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
// Outside every group: no label, machine, plan or project; working, so it sits in another status section.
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

describe("every grouping orders its sessions by the chosen sort", () => {
  for (const group of ["status", "bucket", "machine", "project", "goal", "browser", "trigger"] as const) {
    it(`${group}: recent, oldest first, created both ways, priority`, () => {
      // Recent keeps each grouping's own activity order. A status section
      // has its own: this one (settled turns waiting on the person) leads
      // with the longest wait, exactly as the grouped view always has, and
      // has no direction to flip (arrangeHasDirection).
      const recent = group === "status" ? [...RECENT].reverse() : RECENT;
      expect(groupOrder({ inbox_group: group, inbox_sort: "recent" })).toEqual(recent);
      expect(groupOrder({ inbox_group: group, inbox_sort: "recent", inbox_sort_oldest_first: true })).toEqual(group === "status" ? recent : [...recent].reverse());
      expect(groupOrder({ inbox_group: group, inbox_sort: "created" })).toEqual(CREATED);
      expect(groupOrder({ inbox_group: group, inbox_sort: "created", inbox_sort_oldest_first: true })).toEqual([...CREATED].reverse());
      expect(groupOrder({ inbox_group: group, inbox_sort: "priority" })).toEqual(PRIORITY);
    });
  }

  it("plan: the plan's lead thread opens the group, the rest follow the sort", () => {
    // s1 has the most messages, so it leads the plan whatever the sort.
    expect(groupOrder({ inbox_group: "plan", inbox_sort: "recent" })).toEqual(["s1", "s2", "s3", "s4"]);
    expect(groupOrder({ inbox_group: "plan", inbox_sort: "created" })).toEqual(["s1", "s3", "s4", "s2"]);
    expect(groupOrder({ inbox_group: "plan", inbox_sort: "created", inbox_sort_oldest_first: true })).toEqual(["s1", "s2", "s4", "s3"]);
    expect(groupOrder({ inbox_group: "plan", inbox_sort: "priority" })).toEqual(["s1", "s2", "s4", "s3"]);
  });

  it("reports: a role's group, its standing session first, the rest by the sort", () => {
    const role = { _id: "role1", name: "Ops", status: "active", reports_to: { kind: "user", user_id: ME }, standing: { conversation_id: members[3]._id } };
    const extra = {
      orgTree: { roles: [role], people: [], workspace: { kind: "team", id: TEAM._id } },
      sessions: Object.fromEntries(rows.map((s) => [s._id, IDS.includes(s._id) ? { ...s, org_role_id: "role1" } : s])),
    };
    const lensOrder = (arrange: Record<string, unknown>) => order({ inbox_group: "reports", ...arrange }, extra).filter((s) => IDS.includes(s._id)).map(tagOf);
    expect(lensOrder({ inbox_sort: "recent" })).toEqual(["s4", "s1", "s2", "s3"]);
    expect(lensOrder({ inbox_sort: "created" })).toEqual(["s4", "s3", "s1", "s2"]);
    expect(lensOrder({ inbox_sort: "priority" })).toEqual(["s4", "s2", "s1", "s3"]);
  });

  it("None + Recent and None + Created are the flat lists, either direction", () => {
    expect(order({ inbox_group: "none", inbox_sort: "recent" }).map(tagOf)).toEqual(["w1", ...RECENT]);
    expect(order({ inbox_group: "none", inbox_sort: "recent", inbox_sort_oldest_first: true }).map(tagOf)).toEqual([...RECENT].reverse().concat("w1"));
    expect(order({ inbox_group: "none", inbox_sort: "created" }).map(tagOf)).toEqual(["w1", ...CREATED]);
    expect(order({ inbox_group: "none", inbox_sort: "created", inbox_sort_oldest_first: true }).map(tagOf)).toEqual([...CREATED].reverse().concat("w1"));
  });

  it("None + Priority is one flat list by rank, the unranked after by recent activity", () => {
    expect(order({ inbox_group: "none", inbox_sort: "priority" }).map(tagOf)).toEqual(["s2", "s4", "s1", "w1", "s3"]);
  });

  it("Status + Priority is exactly the legacy Priorities view; Status + Recent the legacy grouped view", () => {
    expect(order({ inbox_group: "status", inbox_sort: "priority" }).map(tagOf)).toEqual(order({ inbox_view_mode: "priorities" }).map(tagOf));
    expect(order({ inbox_group: "status", inbox_sort: "recent" }).map(tagOf)).toEqual(order({ inbox_view_mode: "grouped" }).map(tagOf));
    expect(order({ inbox_group: "none", inbox_sort: "recent" }).map(tagOf)).toEqual(order({ inbox_view_mode: "recent" }).map(tagOf));
    expect(order({ inbox_group: "none", inbox_sort: "created" }).map(tagOf)).toEqual(order({ inbox_view_mode: "time" }).map(tagOf));
  });

  it("a deferred session sinks to the end of its section in every sort", () => {
    // s2 leads Priority (#1) and trails Created; s4 leads nothing. Deferring
    // s2 then s4 sends both to the end, s4 under s2, whatever the sort.
    const deferred = (id: string, at: number) => ({ ...rows.find((s) => tagOf(s) === id)!, is_deferred: true, inbox_deferred_at: at });
    const extra = { sessions: Object.fromEntries(rows.map((s) => [s._id, s])) as Record<string, InboxSession> };
    for (const d of [deferred("s2", NOW - 2 * MIN), deferred("s4", NOW - MIN)]) extra.sessions[d._id] = d;
    const sectionOrder = (arrange: Record<string, unknown>) => order({ inbox_group: "status", ...arrange }, extra).filter((s) => IDS.includes(s._id)).map(tagOf);
    for (const sort of ["recent", "created", "priority"] as const) {
      expect(sectionOrder({ inbox_sort: sort }).slice(-2)).toEqual(["s2", "s4"]);
    }
    expect(sectionOrder({ inbox_sort: "created", inbox_sort_oldest_first: true }).slice(-2)).toEqual(["s2", "s4"]);
  });

  it("a status sort orders inside each section and never moves a session across sections", () => {
    const sections = (o: InboxSession[]) => o.map((s) => (s._id === outsider._id ? "working" : "idle"));
    const byRecent = order({ inbox_group: "status", inbox_sort: "recent" });
    expect(sections(order({ inbox_group: "status", inbox_sort: "created" }))).toEqual(sections(byRecent));
    expect(sections(order({ inbox_group: "status", inbox_sort: "priority" }))).toEqual(sections(byRecent));
  });
});

describe("the Project view's sessions with no project", () => {
  it("the setter writes the pref beside Group and Sort, and the resolver reads it back", () => {
    useInboxStore.setState({ teams: [TEAM], clientState: { ui: { active_team_id: TEAM._id, inbox_group: "project", inbox_sort: "recent" } }, pending: {} } as any);
    const ui = () => useInboxStore.getState().clientState.ui!;
    expect(resolveNoProjectGrouping(ui())).toBe("folder");
    useInboxStore.getState().setInboxNoProject("together");
    expect(ui()).toMatchObject({ inbox_no_project: "together", inbox_group: "project", inbox_sort: "recent" });
    expect(resolveNoProjectGrouping(ui())).toBe("together");
    useInboxStore.getState().setInboxNoProject("folder");
    expect(resolveNoProjectGrouping(ui())).toBe("folder");
    useInboxStore.setState({ clientState: {} } as any);
  });

  it("the keyboard walk follows the pref: folders by size, or one other group among the projects", () => {
    const loose = [row("x1", 6, 60, { git_root: "/x/a", project_path: "/x/a" }), row("x2", 7, 70, { git_root: "/x/b", project_path: "/x/b" }), row("x3", 8, 80, { git_root: "/x/b", project_path: "/x/b" })];
    const extra = { sessions: Object.fromEntries([...members, ...loose].map((s) => [s._id, s])) };
    const walk = (arrange: Record<string, unknown>) => order({ inbox_group: "project", inbox_sort: "recent", ...arrange }, extra).map(tagOf);
    const byFolder = ["s1", "s2", "s3", "s4", "x2", "x3", "x1"];
    expect(walk({})).toEqual(byFolder);
    expect(walk({ inbox_no_project: "folder" })).toEqual(byFolder);
    expect(walk({ inbox_no_project: "together" })).toEqual(["s1", "s2", "s3", "s4", "x1", "x2", "x3"]);
    // Oldest first flips the rows inside the group, as it does in every group.
    expect(walk({ inbox_no_project: "together", inbox_sort_oldest_first: true })).toEqual(["s4", "s3", "s2", "s1", "x3", "x2", "x1"]);
    // The pref belongs to the Project view: another lens keeps its folder tier.
    expect(order({ inbox_group: "goal", inbox_sort: "recent", inbox_no_project: "together" }, extra).map(tagOf)).toEqual(order({ inbox_group: "goal", inbox_sort: "recent" }, extra).map(tagOf));
  });
});
