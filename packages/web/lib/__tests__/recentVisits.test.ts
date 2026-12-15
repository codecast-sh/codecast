import { describe, expect, it } from "bun:test";
import { resolveRecentVisits } from "../recentVisits";

// The recents list is one list behind three surfaces (header menu, Ctrl+Tab
// switcher, palette). Each row resolves the live object behind the visit so
// the row can say what kind of thing it is and what state it is in.

const ME = "user_me";
const base = {
  currentUser: { _id: ME },
  clientState: { ui: { inbox_scope: "mine" } },
  teamInboxIds: new Set<string>(),
  currentSessionId: null,
  teamMembers: [],
  bucketAssignments: {},
  sessions: {},
  conversations: {},
  buckets: {},
  tasks: {},
  plans: {},
  docs: {},
  chatChannels: {},
  recentVisits: [] as any[],
};

describe("resolveRecentVisits", () => {
  it("resolves every kind to its object type with the live row attached", () => {
    const state = {
      ...base,
      sessions: { s1: { _id: "s1", title: "Fix auth", message_count: 3, git_root: "/x/codecast", user_id: ME } },
      tasks: { t1: { _id: "t1", short_id: "ct-1", title: "Ship it", status: "in_progress", priority: "high" } },
      plans: { p1: { _id: "p1", short_id: "pl-1", title: "Big plan", status: "active", progress: { total: 4, done: 1, in_progress: 1, open: 2 } } },
      docs: { d1: { _id: "d1", title: "Spec doc", doc_type: "spec" } },
      chatChannels: { c1: { _id: "c1", name: "design", kind: "public" } },
      buckets: { b1: { _id: "b1", name: "api" } },
      bucketAssignments: { a1: { _id: "a1", conversation_id: "s1", bucket_id: "b1", created_at: 1 } },
      recentVisits: [
        { kind: "session", key: "s1", ts: 9 },
        { kind: "page", key: "page:/tasks/ct-1", path: "/tasks/ct-1", ts: 8 },
        { kind: "page", key: "page:/plans/pl-1", path: "/plans/pl-1", ts: 7 },
        { kind: "page", key: "page:/docs/d1", path: "/docs/d1", ts: 6 },
        { kind: "page", key: "page:/chat/c1", path: "/chat/c1", ts: 5 },
        { kind: "view", key: "label:b1", ts: 4 },
        { kind: "view", key: "project:codecast", label: "codecast", path: "/x/codecast", ts: 3 },
        { kind: "page", key: "page:/inbox", path: "/inbox", label: "Inbox", ts: 2 },
      ],
    };
    const rows = resolveRecentVisits(state, 20);
    expect(rows.map((r) => [r.objectType, r.title])).toEqual([
      ["session", "Fix auth"],
      ["task", "Ship it"],
      ["plan", "Big plan"],
      ["doc", "Spec doc"],
      ["channel", "design"],
      ["label", "api"],
      ["project", "codecast"],
      ["page", "Inbox"],
    ]);
    expect(rows[1].entity.short_id).toBe("ct-1");
    expect(rows[2].entity.progress.total).toBe(4);
    expect(rows[3].entity.doc_type).toBe("spec");
    expect(rows[4].entity.kind).toBe("public");
    expect(rows[5].sessionCount).toBe(1);
    expect(rows[6].sessionCount).toBe(1);
    expect(rows[6].projectPath).toBe("/x/codecast");
  });

  it("keeps the object type when the row has left the store, falling back to the label", () => {
    const state = {
      ...base,
      recentVisits: [{ kind: "page", key: "page:/tasks/ct-9", path: "/tasks/ct-9", label: "Old task", ts: 1 }],
    };
    const [row] = resolveRecentVisits(state, 10);
    expect(row.objectType).toBe("task");
    expect(row.entity).toBeUndefined();
    expect(row.title).toBe("Old task");
  });

  it("keeps a teammate's session you opened, drops another team's work", () => {
    const mine = "k7abcdefghijklmnopqrstuvwxyz0123";
    const teammate = "k7tttttttttttttttttttttttttttttt";
    const otherTeam = "k7zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
    const state = {
      ...base,
      // The inbox scope hides the teammate's row; history must not.
      clientState: { ui: { inbox_scope: "mine", active_team_id: "team_a" } },
      sessions: {
        [mine]: { _id: mine, title: "Mine", message_count: 1, user_id: ME, team_id: "team_b" },
        [teammate]: { _id: teammate, title: "x influence", message_count: 4, user_id: "user_pal", team_id: "team_a" },
        [otherTeam]: { _id: otherTeam, title: "Other team", message_count: 1, user_id: "user_far", team_id: "team_b" },
      },
      conversations: { convOnly: { _id: "convOnly", title: "From search", message_count: 2 } },
      recentVisits: [
        { kind: "session", key: otherTeam, ts: 4 },
        { kind: "session", key: teammate, ts: 3 },
        { kind: "session", key: mine, ts: 2 },
        { kind: "session", key: "convOnly", ts: 1 },
      ],
    };
    expect(resolveRecentVisits(state, 10).map((r) => r.title)).toEqual(["x influence", "Mine", "From search"]);
  });
});

describe("filter views in recents", () => {
  it("a Top N or machine view reads by its label but reopens by its key", () => {
    const state = {
      ...base,
      recentVisits: [
        { kind: "view", key: "project:pr:3", label: "Top 3", ts: 2 },
        { kind: "view", key: "project:mc:m2", label: "jb-m2-pro", ts: 1 },
      ],
    };
    const rows = resolveRecentVisits(state, 20);
    expect(rows.map((r) => [r.title, r.projectName])).toEqual([["Top 3", "pr:3"], ["jb-m2-pro", "mc:m2"]]);
  });
});

// ct-111513: Recently viewed made a priority's sessions hard to find. Every
// priority page read "Priority", a priority and its own session took two rows,
// and the Priorities page row spelled out its query string. The recorded case
// below is the menu at 5:09 of replay rp-39265, where the working session the
// person wanted ("Priority sessions opt-in") sat at row 16 under four rows all
// titled "Priority".
import { visitHref } from "../recentVisits";
import { visitDetailParts } from "../recentVisitDetails";

const cid = (n: number) => `jx7${String(n).padStart(29, "0")}`;
const priority = (n: number, title: string, session_id?: string) => ({
  _id: `prio_${n}`, short_id: `pri-${n}`, title, status: "active", workspace: `user:${ME}`, user_id: ME,
  mine: true, items: [], sessions: [], session_count: 0, session_count_more: false,
  ...(session_id ? { session_id, session_run: true } : {}),
});
const session = (id: string, title: string, extra: any = {}) => ({
  _id: id, title, message_count: 5, user_id: ME, git_root: "/x/codecast", agent_type: "claude_code", ...extra,
});
const row = (r: any) => `${r.title} · ${visitDetailParts(r, []).join(" · ")}`;

describe("priorities in Recently viewed (ct-111513)", () => {
  it("names a priority page by its priority, and an unknown one by its id", () => {
    const state = {
      ...base,
      priorities: {
        prio_60: priority(60, "Calibrate priorities and session mapping"),
        prio_264: priority(264, "Prompt X-ray and admin chips"),
      },
      recentVisits: [
        { kind: "page", key: "page:/priorities/pri-60", path: "/priorities/pri-60", label: "Priority", ts: 3 },
        { kind: "page", key: "page:/priorities/pri-264", path: "/priorities/pri-264", label: "Priority", ts: 2 },
        { kind: "page", key: "page:/priorities/pri-301", path: "/priorities/pri-301", label: "Priority", ts: 1 },
      ],
    };
    const rows = resolveRecentVisits(state, 10);
    expect(rows.map((r) => r.title)).toEqual([
      "Calibrate priorities and session mapping",
      "Prompt X-ray and admin chips",
      "Priority pri-301",
    ]);
    expect(visitDetailParts(rows[0], []).join(" · ")).toContain("pri-60");
    expect(visitDetailParts(rows[1], []).join(" · ")).toContain("pri-264");
  });

  it("folds a priority and its own session into one row at the later visit", () => {
    const own = cid(60);
    const other = cid(61);
    const state = {
      ...base,
      priorities: { prio_60: priority(60, "Calibrate priorities and session mapping", own) },
      sessions: {
        [own]: session(own, "Calibrate priorities and session mapping"),
        [other]: session(other, "Priority sessions opt-in"),
      },
      recentVisits: [
        { kind: "session", key: own, ts: 20 },
        { kind: "page", key: "page:/priorities/pri-60", path: "/priorities/pri-60", label: "Priority", ts: 10 },
        { kind: "session", key: other, ts: 5 },
      ],
    };
    const rows = resolveRecentVisits(state, 10);
    const forPri60 = rows.filter((r) => r.sessionId === own || r.path?.startsWith("/priorities/pri-60"));
    expect(forPri60.length).toBe(1);
    const [folded] = forPri60;
    expect(folded.ts).toBe(20);
    expect(visitHref(folded)?.startsWith("/priorities/pri-60")).toBe(true);
    // It carries the session, so the row can show the session's live state.
    expect([folded.sessionId, folded.entity?._id, folded.entity?.session_id]).toContain(own);
    // A session that is not the priority's own keeps its own row.
    expect(rows.some((r) => r.sessionId === other)).toBe(true);
    expect(rows.length).toBe(2);
  });

  it("a page row's detail line carries no query string or encoded ids", () => {
    const path = "/priorities?person=kd77bg6rtwfx3z2544mjg19sz97zvx5g&hide=team%3Ak97404zz9ka7814rvxh4wr4c598jx3hh%2Cuser%3Akd77bg6rtwfx3z2544mjg19sz97zvx5g";
    const state = { ...base, recentVisits: [{ kind: "page", key: `page:${path}`, path, label: "Priorities", ts: 1 }] };
    const [r] = resolveRecentVisits(state, 10);
    const detail = visitDetailParts(r, []).join(" · ");
    expect(detail).not.toContain("?");
    expect(detail).not.toContain("%");
    expect(detail).not.toContain("kd77");
    // Where it opens is unchanged.
    expect(visitHref(r)).toBe(path);
  });

  it("the recorded menu (rp-39265 @ 5:09): distinct rows, each priority once, the working session higher", () => {
    // Order and titles from the frame; pri-N's own session sits beside its page.
    const visits: any[] = [];
    const sessions: Record<string, any> = {};
    let n = 0;
    const push = (v: any) => visits.push({ ...v, ts: 1000 - visits.length });
    const sess = (title: string, extra: any = {}) => {
      const id = cid(++n);
      sessions[id] = session(id, title, extra);
      push({ kind: "session", key: id });
      return id;
    };
    const page = (p: string, label: string) => push({ kind: "page", key: `page:${p}`, path: p, label });
    const own: Record<number, string> = {};
    page("/priorities?person=kd77bg6rtwfx3z2544mjg19sz97zvx5g&hide=team%3Ak97404zz9ka7814rvxh4wr4c598jx3hh%2Cuser%3Akd77bg6rtwfx3z2544mjg19sz97zvx5g%2Cteam%3Ak97cc9y1a48swe3kfnwcs44a857wmxj2", "Priorities");
    sess("Priority sessions build");
    sess("Strategy Advisor");
    sess("Change request pipeline", { git_root: "/x/union-mobile" });
    sess("Deploy flow design", { git_root: "/x/union-mobile" });
    page("/priorities/pri-301", "Priority");
    own[60] = sess("Calibrate priorities and session mapping", { git_root: "/x/jason" });
    page("/priorities/pri-60", "Priority");
    sess("Strategy advisor inputs", { git_root: "/x/union-mobile" });
    sess("Remove Prompt X-ray", { git_root: "/x/union-mobile" });
    own[264] = sess("Prompt X-ray and admin chips", { git_root: "/x/jason" });
    page("/priorities/pri-264", "Priority");
    own[309] = sess("Deploys, flows and change requests as one system", { git_root: "/x/jasonbenn" });
    page("/priorities/pri-309", "Priority");
    sess("Done-enough daily priority", { git_root: "/x/.claude" });
    const optIn = sess("Priority sessions opt-in");
    for (const t of [
      "Distractedness specialist", "Flows map research", "Priorities allocation bug", "Show recent activity time",
      "Call top bar duplication", "Unwanted teammate notifications", "Expand recently completed",
      "Adversarial review of freeze", "Priority completion bug", "Per-device mute option",
      "Checkout recovery and CI fixes", "Proposal message filtering", "Merge priorities and changes views",
      "Priority connection display",
    ]) sess(t);
    expect(visits.length).toBe(30);

    const state = {
      ...base,
      sessions,
      priorities: {
        prio_60: priority(60, "Calibrate priorities and session mapping", own[60]),
        prio_264: priority(264, "Prompt X-ray and admin chips", own[264]),
        prio_309: priority(309, "Deploys, flows and change requests as one system", own[309]),
      },
      recentVisits: visits,
    };
    const rows = resolveRecentVisits(state, 30);
    // Every row tells itself apart by its title, not only by a path on its detail line.
    const titles = rows.map((r) => r.title);
    expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([]);
    const shown = rows.map(row);
    expect(new Set(shown).size).toBe(shown.length);
    for (const p of [60, 264, 309]) {
      const hits = rows.filter((r) => r.sessionId === own[p] || r.path?.startsWith(`/priorities/pri-${p}`));
      expect(hits.length).toBe(1);
    }
    const at = rows.findIndex((r) => r.sessionId === optIn);
    expect(at + 1).toBeLessThanOrEqual(13);
  });
});
