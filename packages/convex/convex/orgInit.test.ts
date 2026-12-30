import { describe, expect, test } from "bun:test";
import { readUnplaced } from "./orgUnplaced";
import { makeFakeDb } from "./testDb";
import { ANALYSIS_CAPS, computeAnalysisInputs, computeAnalysisOrg, computeAnalysisWork, longRunningSessions, performApplyDecision, searchLanding, sessionUseOf } from "./orgInit";
import { goalSources, joinGoalReads, readGoalSource, readSaid, readStatedGoals } from "./orgSaid";
import { GapLog, pagesInProcess, readRepoCommits, readWorkRows } from "./orgInputPages";
import type { AskModel } from "./lib/statedGoals";
import { orgProposalBlock } from "@codecast/shared/contracts/orgProposal";
import { charterText, giveCharter } from "./roleCharter.testkit";
// Org init (docs/architecture/org-init.md O1, O2): the analyzer's inputs are
// bounded and access checked, and applying an answered proposal is idempotent.

const ME = "u".repeat(31) + "m"; // team admin, caller
const MATE = "u".repeat(31) + "t";
const OUTSIDER = "u".repeat(31) + "o";
const TEAM = "teams_acme" as any;
const WS = `team:${TEAM}`;
const NOW = 1_800_000_000_000;
const H = 60 * 60 * 1000;
const D = 24 * H;

const P = "projects_p";
const Q = "projects_q";
const PLAN = "plans_pl1";
const S1 = "conversations_s1";
const STACK = "decision_stacks_1";

function fixtures(extra: Record<string, any[]> = {}) {
  return makeFakeDb({
    users: [
      { _id: ME, name: "Me", email: "me@x.ai" },
      { _id: MATE, name: "Mate", email: "mate@x.ai" },
      { _id: OUTSIDER, name: "Outsider", email: "o@x.ai" },
    ],
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    teams: [{ _id: TEAM, name: "Acme", features: { chat: true, calls: true } }],
    counters: [],
    org_roles: [],
    org_role_history: [],
    org_templates: [],
    anchors: [],
    initiatives: [],
    inbox_buckets: [{ _id: "inbox_buckets_1", user_id: ME, name: "growth", sort_order: 0 }],
    bucket_assignments: [{ _id: "ba1", user_id: ME, conversation_id: S1, bucket_id: "inbox_buckets_1" }],
    projects: [
      { _id: P, user_id: ME, team_id: TEAM, workspace: WS, short_id: "pr-1", title: "Growth", description: "Bring users in", status: "active", project_path: "/repo/growth", created_at: 1, updated_at: NOW - 10 * H },
      { _id: Q, user_id: ME, team_id: TEAM, workspace: WS, short_id: "pr-2", title: "Billing", status: "active", project_path: "/repo/billing", created_at: 1, updated_at: NOW - 10 * H },
      // Another workspace's project: never in the answer.
      { _id: "projects_x", user_id: OUTSIDER, workspace: `user:${OUTSIDER}`, short_id: "pr-9", title: "Secret", status: "active", created_at: 1, updated_at: NOW },
    ],
    plans: [
      { _id: PLAN, user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "pl-1", title: "Launch", status: "active", goal: "Ship it", created_at: 1, updated_at: NOW - 3 * H },
    ],
    tasks: [
      { _id: "tasks_t1", user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "ct-1", source: "human", title: "Landing page", task_type: "task", status: "in_progress", priority: "high", created_at: 1, updated_at: NOW - H },
      { _id: "tasks_t2", user_id: ME, team_id: TEAM, workspace: WS, plan_id: PLAN, short_id: "ct-2", source: "human", title: "Wire analytics", task_type: "task", status: "open", priority: "medium", created_at: 1, updated_at: NOW - 5 * H },
      { _id: "tasks_t3", user_id: ME, team_id: TEAM, workspace: WS, short_id: "ct-3", source: "human", title: "Unfiled", task_type: "task", status: "open", priority: "low", created_at: 1, updated_at: NOW - 2 * H },
    ],
    docs: [
      { _id: "docs_d1", user_id: ME, team_id: TEAM, workspace: WS, project_id: P, title: "Launch notes", content: "# Launch notes", doc_type: "note", created_at: 1, updated_at: NOW - 4 * H },
      { _id: "docs_d2", user_id: ME, team_id: TEAM, workspace: WS, title: "Design", content: "# Design", doc_type: "design", created_at: 1, updated_at: NOW - 4 * H },
    ],
    conversations: [
      { _id: S1, user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", title: "Growth session", short_id: "jx1", session_id: "s1", project_path: "/repo/growth", git_root: "/repo/growth", git_remote_url: "git@github.com:acme/growth.git", updated_at: NOW - 2 * H, created_at: 1, message_count: 3 },
      // A teammate's private row: not the caller's to count.
      { _id: "conversations_s2", user_id: MATE, team_id: TEAM, is_private: true, status: "active", agent_type: "claude", title: "Mate private", short_id: "jx2", project_path: "/repo/billing", updated_at: NOW - H, created_at: 1, message_count: 3 },
    ],
    session_insights: [
      { _id: "si1", conversation_id: S1, team_id: TEAM, actor_user_id: ME, source: "idle", generated_at: NOW - 3 * H, summary: "x", headline: "Landing shipped", outcome_type: "shipped", themes: ["growth", "landing"] },
      { _id: "si2", conversation_id: S1, team_id: TEAM, actor_user_id: ME, source: "idle", generated_at: NOW - 40 * D, summary: "old", outcome_type: "blocked", themes: ["old"] },
    ],
    chat_channels: [{ _id: "chat_channels_1", team_id: TEAM, name: "general", created_at: 1 }],
    chat_messages: [{ _id: "cm1", channel_id: "chat_channels_1", user_id: ME, content: "hi", created_at: NOW - H }],
    session_decisions: [
      { _id: "sd1", conversation_id: S1, session_id: "s1", user_id: ME, short_id: "sd-1", question: "Blue or green?", options: [{ label: "Blue" }, { label: "Green" }], blocking: true, status: "pending", category: "approach", created_at: NOW - 6 * H },
    ],
    decision_stacks: [
      { _id: STACK, short_id: "ds-1", title: "Adopt the org for Acme", team_id: TEAM, owner_user_id: ME, decision_ids: [], policy: {}, status: "open", created_at: NOW - H, updated_at: NOW - H },
    ],
    session_owners: [],
    managed_sessions: [],
    messages: [],
    user_presence: [],
    project_updates: [],
    commits: [],
    transcripts: [],
    chat_channel_members: [],
    artifacts: [],
    conversation_images: [],
    ...extra,
  });
}

const ctxOf = (db: any) => ({ db }) as any;
/** A stand-in for the stated goals' model read: picks each candidate whose text says "goal" or "initiatives", quoting it whole. */
const goalAsk: AskModel = async (req) => {
  const goals = req.prompt.split(/\n\n(?=\[\d+\] )/).flatMap((block) => {
    const m = /^\[(\d+)\] [^\n]*\n([\s\S]*)$/.exec(block);
    return m && /goal|initiatives/i.test(m[2]) ? [{ i: Number(m[1]), quote: m[2] }] : [];
  });
  return JSON.stringify({ goals });
};

describe("org.analysisInputs", () => {
  test("reads the workspace inside the window, capped, with private rows and other workspaces left out", async () => {
    const db = fixtures();
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.workspace).toEqual({ kind: "team", id: TEAM, name: "Acme" });
    expect(r.projects.map((p) => p.title).sort()).toEqual(["Billing", "Growth"]);
    expect(r.projects.find((p) => p.title === "Growth")).toMatchObject({ tasks: { total: 1, open: 1, by_status: { in_progress: 1 } }, plans: 1, description: "Bring users in" });
    expect(r.plans).toEqual([expect.objectContaining({ short_id: "pl-1", progress: { total: 1, done: 0, in_progress: 0, open: 1, source: "window" } })]);
    expect(r.tasks).toEqual({ total: 3, by_status: { in_progress: 1, open: 2 }, unfiled_open: 1, truncated: false, closed_counted: "inside the window only" });
    expect(r.docs_by_type).toEqual({ note: 1, design: 1 });
    // Sessions: the caller's row counts; the teammate's private row does not.
    expect(r.sessions.total).toBe(1);
    expect(r.members.find((m) => m.is_me)).toMatchObject({ sessions_30d: 1, by_project_path: { "/repo/growth": 1 } });
    expect(r.members.find((m) => m.name === "Mate")).toMatchObject({ sessions_30d: 0 });
    expect(r.git_roots).toEqual([{ git_root: "/repo/growth", remote_url: "git@github.com:acme/growth.git", repo: "acme/growth", sessions: 1 }]);
    expect(r.labels).toEqual([{ name: "growth", count: 1 }]);
    // Insights: the 40 day old row is outside the window.
    expect(r.insights).toMatchObject({ total: 1, outcomes: { shipped: 1 }, themes: [{ name: "growth", count: 1 }, { name: "landing", count: 1 }] });
    expect(r.channels).toEqual([{ id: "chat_channels_1", name: "general", messages_30d: 1, last_at: NOW - H }]);
    expect(r.decisions_open_by_category).toEqual({ approach: 1 });
    expect(r.org).toMatchObject({ roles: [], whole_workspace_roles: 0 });
    expect(r.org.projects_without_role.map((p) => p.title).sort()).toEqual(["Billing", "Growth"]);
    expect(r.window_days).toBe(30);
    expect(r.caps).toBe(ANALYSIS_CAPS);
  });

  // initiatives-projects-role-page.md I1, I2: who answers for the work, from the top of the tree down.
  test("coverage reads the initiatives, each project's lead and the work outside any project, inside the workspace", async () => {
    const db = fixtures({
      initiatives: [
        { _id: "initiatives_a", user_id: ME, team_id: TEAM, workspace: WS, short_id: "in-1", title: "Reach 1000 users", status: "active", health: "at_risk", health_at: NOW - D, project_ids: [P, Q], created_at: 1, updated_at: NOW },
        { _id: "initiatives_b", user_id: ME, team_id: TEAM, workspace: WS, short_id: "in-2", title: "Hire", status: "planned", health: "none", owner: { kind: "user", user_id: ME }, project_ids: [], created_at: 1, updated_at: NOW },
        // Another workspace's goal: never in the answer.
        { _id: "initiatives_x", user_id: OUTSIDER, workspace: `user:${OUTSIDER}`, short_id: "in-9", title: "Secret goal", status: "active", health: "none", project_ids: [], created_at: 1, updated_at: NOW },
      ],
      org_roles: [
        { _id: "org_roles_g", user_id: ME, team_id: TEAM, short_id: "or-1", name: "Growth lead", handle: "growth", status: "active", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, created_at: 1, updated_at: 1 },
        // A whole workspace role leads nothing, so it hides no gap.
        { _id: "org_roles_c", user_id: ME, team_id: TEAM, short_id: "or-2", name: "Head of People", handle: "head-of-people", status: "active", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, created_at: 1, updated_at: 1 },
      ],
    });
    const { coverage } = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(coverage).toMatchObject({ active_initiatives: 1, active_without_owner: 1, with_work: 1, with_lead: 1 });
    expect(coverage!.initiatives.map((i) => i.short_id)).toEqual(["in-1", "in-2"]);
    expect(coverage!.initiatives[0]).toMatchObject({ health: "at_risk", projects_without_lead: 0, projects: [{ title: "Growth", lead: "@growth", has_work: true }, { title: "Billing", has_work: false }] });
    expect(coverage!.initiatives[1].owner).toEqual({ kind: "user", name: "Me" });
    expect(coverage!.projects).toEqual([expect.objectContaining({ title: "Growth", lead: "@growth", lead_by: "scope", open_tasks: 1, open_plans: 1, initiatives: ["in-1"] })]);
    // The one loose task; the plan is filed, so no plan is outside.
    expect(coverage!.outside).toMatchObject({ plans: [], open_tasks: 1 });
  });

  // org-roles-run-work.md R2: the facts a person would use to say "this session is already a role".
  test("a session older than a week is listed with its age, helpers, routines, pinned state, first message and projects; a young one and a standing one are not", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, updated_at: NOW - H, created_at: 1, message_count: 10 };
    const db = fixtures({
      conversations: [
        { ...base, _id: "conversations_old", short_id: "jxold", title: "Market growth mandate", started_at: NOW - 34 * D, message_count: 17000, project_path: "/repo/growth", thread_state: "Daily market growth run is complete\nStatus: deploy verified", thread_state_status: "dormant" },
        { ...base, _id: "conversations_h1", short_id: "jxh1", title: "helper", started_at: NOW - 2 * D, parent_conversation_id: "conversations_old", is_subagent: true },
        { ...base, _id: "conversations_h2", short_id: "jxh2", title: "helper", started_at: NOW - D, parent_conversation_id: "conversations_old", is_subagent: true },
        { ...base, _id: "conversations_young", short_id: "jxyoung", title: "Fix a bug", started_at: NOW - 2 * D },
        { ...base, _id: "conversations_standing", short_id: "jxstand", title: "Head of People", started_at: NOW - 60 * D, standing_role_id: "org_roles_1", anchor_id: "anchors_1" },
      ],
      agent_tasks: [
        { _id: "agent_tasks_1", user_id: ME, short_id: "tr-886", title: "Daily growth run", originating_conversation_id: "conversations_old", schedule_type: "recurring", interval_ms: D, status: "scheduled" },
        { _id: "agent_tasks_2", user_id: ME, short_id: "tr-2", title: "One check", originating_conversation_id: "conversations_old", schedule_type: "once", status: "scheduled" },
      ],
      tasks: [
        { _id: "tasks_f1", user_id: ME, team_id: TEAM, workspace: WS, project_id: Q, short_id: "ct-9", title: "Filed by the old session", task_type: "task", status: "open", priority: "low", created_from_conversation: "conversations_old", created_at: 1, updated_at: NOW - H },
      ],
      messages: [
        { _id: "messages_1", conversation_id: "conversations_old", role: "user", content: "Steer our top of funnel to get true breadth across all market segments." },
        { _id: "messages_2", conversation_id: "conversations_old", role: "assistant", content: "I will work in three passes." },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.sessions.long_running).toMatchObject({ min_age_days: 7, old_enough: 1, listed: 1 });
    expect(r.sessions.long_running.rows).toEqual([expect.objectContaining({
      short_id: "jxold", title: "Market growth mandate", started_at: NOW - 34 * D, age_days: 34, messages: 17000, helpers: 2,
      routines: [{ short_id: "tr-886", title: "Daily growth run", schedule: "recurring", every_ms: D }],
      state_line: "Daily market growth run is complete", state_status: "dormant",
      first_message: "Steer our top of funnel to get true breadth across all market segments.",
      // Its work share by project: the task it filed under Billing; Growth, its path's project, has nothing counted and leaves the row.
      projects: [{ short_id: "pr-2", title: "Billing", tasks: 1, commits_30d: 0, messages_7d: 0, bound: false }], tasks_filed: 1, private: false,
    })]);
  });

  // Union, 2026-09-22: the growth seat got a four project area because its row
  // listed four projects with one task in each. The counts say which dominates.
  test("a long running row's projects carry its work share: tasks touched, commits of the window and messages of the week that name each, biggest first", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, updated_at: NOW - H, created_at: 1, message_count: 10 };
    const db = fixtures({
      conversations: [{ ...base, _id: "conversations_old", short_id: "jxold", title: "Growth engine", started_at: NOW - 34 * D, project_path: "/repo/billing", active_task_id: "tasks_b1" }],
      tasks: [
        { _id: "tasks_b1", user_id: ME, team_id: TEAM, workspace: WS, project_id: Q, short_id: "ct-11", title: "Invoice retries", task_type: "task", status: "in_progress", priority: "low", created_from_conversation: "conversations_old", created_at: 1, updated_at: NOW - H },
        { _id: "tasks_g1", user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "ct-12", title: "Cold email daily run", task_type: "task", status: "open", priority: "low", created_at: 1, updated_at: NOW - H },
      ],
      commits: [
        // Names Growth by its short id; another through the task it carries; a one word title ("Growth") is never named by its word alone; one outside the window; one that names nothing.
        { _id: "commits_1", conversation_id: "conversations_old", sha: "a1", message: "pr-1: warm the list", author_name: "Me", author_email: "me@x.ai", timestamp: NOW - 2 * D, files_changed: 1, insertions: 1, deletions: 0 },
        { _id: "commits_2", conversation_id: "conversations_old", sha: "a2", message: "ct-12 retries", author_name: "Me", author_email: "me@x.ai", timestamp: NOW - 3 * D, files_changed: 1, insertions: 1, deletions: 0, task_ids: ["tasks_g1"] },
        { _id: "commits_3", conversation_id: "conversations_old", sha: "a3", message: "growth: bring users in faster", author_name: "Me", author_email: "me@x.ai", timestamp: NOW - 4 * D, files_changed: 1, insertions: 1, deletions: 0 },
        { _id: "commits_4", conversation_id: "conversations_old", sha: "a4", message: "pr-1: old", author_name: "Me", author_email: "me@x.ai", timestamp: NOW - 40 * D, files_changed: 1, insertions: 1, deletions: 0 },
        { _id: "commits_5", conversation_id: "conversations_old", sha: "a5", message: "tidy", author_name: "Me", author_email: "me@x.ai", timestamp: NOW - D, files_changed: 1, insertions: 1, deletions: 0 },
      ],
      messages: [
        { _id: "messages_1", conversation_id: "conversations_old", role: "user", content: "Bring users in through the growth loop", timestamp: NOW - H },
        { _id: "messages_2", conversation_id: "conversations_old", role: "assistant", content: "Working pr-1 now; the billing task waits.", timestamp: NOW - H },
        // A tool result naming the project is not a word anyone wrote.
        { _id: "messages_3", conversation_id: "conversations_old", role: "tool", content: "pr-1 pr-1 pr-1", timestamp: NOW - H },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.sessions.long_running.rows[0].projects).toEqual([
      { short_id: "pr-1", title: "Growth", tasks: 0, commits_30d: 2, messages_7d: 1, bound: false },
      { short_id: "pr-2", title: "Billing", tasks: 1, commits_30d: 0, messages_7d: 0, bound: true },
    ]);
    // Growth is not on the org slice's list (never filed there, not bound); the session's own read put it there.
    const listed = await longRunningSessions(ctxOf(db), ME as any, TEAM, NOW, (await computeAnalysisWork(ctxOf(db), ME as any, TEAM)).handoff, []);
    expect(listed.rows[0].projects.map((p: any) => p.short_id)).toEqual(["pr-2"]);
  });

  // A landing usually sits further back than the activity window: on Union a 30
  // day read found one for 4 of 44 stale records (2026-09-23).
  test("a flagged record's landing is searched over three months in its own read, under a cap the search reports", async () => {
    const D = 24 * H;
    const commit = (id: string, days: number, message: string, extra: any = {}) => ({ _id: id, repository: "acme/growth", team_id: TEAM, branch: "main", sha: `${id}0000000000`, message, author_name: "Me", author_email: "me@x.ai", timestamp: NOW - days * D, files_changed: 1, insertions: 1, deletions: 0, ...extra });
    const db = fixtures({
      tasks: [
        // Open, quiet for 45 days, never had a session: stale; its landing is 60 days back, outside the 30 day activity read.
        { _id: "tasks_t1", user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "ct-1", source: "human", title: "Landing page hero copy", task_type: "task", status: "open", priority: "high", created_at: 1, updated_at: NOW - 50 * D },
      ],
      commits: [commit("c1", 60, "landing hero: copy pass"), commit("c2", 100, "ct-1 first cut, too old"), commit("c3", 20, "unrelated")],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.activity.stale.tasks).toEqual([expect.objectContaining({ short_id: "ct-1", reason: "open, untouched 45d", landing: [{ sha: "c10000000000", at: NOW - 60 * D, line: "landing hero: copy pass" }] })]);
    expect(r.activity.landing).toEqual({ window_days: 90, commits_searched: 2, truncated: false });
    // At the cap the search says so; the record's landing is what the read reached.
    const gaps = new GapLog();
    const read = await readRepoCommits(pagesInProcess(ctxOf(db), { userId: ME as any, teamId: TEAM }), ["acme/growth"], NOW, gaps, undefined, 1);
    expect(gaps.cut).toEqual([{ section: "commits of acme/growth (90 days)", read: 1 }]);
    const capped = searchLanding(read, [{ short_id: "ct-1", title: "Landing page hero copy" }]);
    expect(capped).toEqual({ window_days: 90, commits_searched: 1, truncated: true, by_record: { "ct-1": [] } });
  });

  // The reviewer never read a word a person wrote (org-eval, 2026-09-23).
  test("said: the team's ended calls with their summaries, and the chat threads where a person decided, asked or named a role or project; what the caller may not read is not there", async () => {
    const D = 24 * H;
    const PRIV = "chat_channels_priv";
    const db = fixtures({
      org_roles: [{ _id: "org_roles_g", user_id: ME, team_id: TEAM, short_id: "or-1", handle: "growth", name: "Growth lead", status: "active", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, created_at: 1, updated_at: 1 }],
      transcripts: [
        { _id: "transcripts_1", short_id: "cl-1", room_key: "channel:chat_channels_1", team_id: TEAM, started_by: MATE, status: "ended", started_at: NOW - 2 * D, ended_at: NOW - 2 * D + H, title: "Pricing huddle", participants: [{ id: ME, name: "Me" }, { id: MATE, name: "Mate" }], summary: "Agreed to raise the price.", action_items: ["Me: update the page"], routes: [], last_seq: 3 },
        // A private channel's huddle the caller was not in: not readable.
        { _id: "transcripts_2", room_key: `channel:${PRIV}`, team_id: TEAM, started_by: MATE, status: "ended", started_at: NOW - 3 * D, ended_at: NOW - 3 * D + H, title: "Private", participants: [{ id: MATE, name: "Mate" }], summary: "secret", action_items: [], routes: [], last_seq: 3 },
        // A recording its creator never shared, a live call, one outside the window, and one with nothing said.
        { _id: "transcripts_3", room_key: "rec:01ARZ3NDEKTSV4RRFFQ69G5FAV", team_id: TEAM, started_by: ME, status: "ended", started_at: NOW - D, title: "My memo", summary: "mine", routes: [], last_seq: 1 },
        { _id: "transcripts_4", room_key: "channel:chat_channels_1", team_id: TEAM, started_by: ME, status: "live", started_at: NOW - H, participants: [{ id: ME, name: "Me" }], routes: [], last_seq: 1 },
        { _id: "transcripts_5", room_key: "channel:chat_channels_1", team_id: TEAM, started_by: ME, status: "ended", started_at: NOW - 40 * D, participants: [{ id: ME, name: "Me" }], summary: "old", routes: [], last_seq: 1 },
        // A huddle that ended before a word was spoken or written.
        { _id: "transcripts_6", room_key: "channel:chat_channels_1", team_key: TEAM, team_id: TEAM, started_by: ME, status: "ended", started_at: NOW - D, participants: [], routes: [], last_seq: 0 },
        // A short huddle, too little said for a summary: its own lines are read, the ones that decide or ask.
        { _id: "transcripts_7", short_id: "cl-7", room_key: "channel:chat_channels_1", team_id: TEAM, started_by: ME, status: "ended", started_at: NOW - 6 * H, ended_at: NOW - 6 * H + 120_000, title: "Quick sync", participants: [{ id: ME, name: "Me" }, { id: MATE, name: "Mate" }], summary_status: "skipped", routes: [], last_seq: 4 },
      ],
      transcript_segments: [
        { _id: "ts_1", transcript_id: "transcripts_7", seq: 1, speaker_id: ME, speaker_name: "Me", text: "Morning.", t0: 1000, t1: 2000 },
        { _id: "ts_2", transcript_id: "transcripts_7", seq: 2, speaker_id: ME, speaker_name: "Me", text: "Let's drop the ads this month.", t0: 2000, t1: 5000 },
        { _id: "ts_3", transcript_id: "transcripts_7", seq: 3, speaker_id: MATE, speaker_name: "Mate", text: "Can you tell the growth lead?", t0: 6000, t1: 8000 },
        { _id: "ts_4", transcript_id: "transcripts_7", seq: 4, speaker_id: ME, speaker_name: "Me", text: "Sure.", t0: 9000, t1: 9500 },
        // A summarised call's own words: the summary kept the decision and dropped the number.
        { _id: "ts_5", transcript_id: "transcripts_1", seq: 1, speaker_id: MATE, speaker_name: "Mate", text: "Our goal is 250 dollars", t0: 1000, t1: 2000 },
        { _id: "ts_6", transcript_id: "transcripts_1", seq: 2, speaker_id: MATE, speaker_name: "Mate", text: "or less per introduction.", t0: 2000, t1: 3000 },
        { _id: "ts_7", transcript_id: "transcripts_1", seq: 3, speaker_id: ME, speaker_name: "Me", text: "Fine by me.", t0: 4000, t1: 5000 },
        // The private huddle states one too: never read.
        { _id: "ts_8", transcript_id: "transcripts_2", seq: 1, speaker_id: MATE, speaker_name: "Mate", text: "The goal is to sell.", t0: 1000, t1: 2000 },
      ],
      chat_channels: [
        { _id: "chat_channels_1", team_id: TEAM, name: "general", kind: "public", created_by: ME, created_at: 1, updated_at: 1 },
        { _id: PRIV, team_id: TEAM, name: "leads", kind: "private", created_by: MATE, created_at: 1, updated_at: 1 },
        { _id: "chat_channels_dm", team_id: TEAM, name: "me-mate", kind: "dm", created_by: ME, created_at: 1, updated_at: 1 },
      ],
      chat_channel_members: [{ _id: "ccm1", channel_id: PRIV, user_id: MATE, added_by: MATE, added_at: 1 }, { _id: "ccm2", channel_id: "chat_channels_dm", user_id: ME, added_by: ME, added_at: 1 }],
      chat_messages: [
        // A decision with an ask in reply, and an agent's reply that is context, not a signal.
        { _id: "cm_root1", team_id: TEAM, channel_id: "chat_channels_1", user_id: ME, content: "We decided to drop the old funnel.", created_at: NOW - 5 * D },
        { _id: "cm_r1a", team_id: TEAM, channel_id: "chat_channels_1", thread_root_id: "cm_root1", user_id: MATE, content: "Can you own the migration?", created_at: NOW - 5 * D + H },
        { _id: "cm_r1b", team_id: TEAM, channel_id: "chat_channels_1", thread_root_id: "cm_root1", user_id: MATE, author_kind: "agent", content: "Decided: I will do it.", created_at: NOW - 5 * D + 2 * H },
        { _id: "cm_r1c", team_id: TEAM, channel_id: "chat_channels_1", thread_root_id: "cm_root1", user_id: MATE, content: "ok", created_at: NOW - 5 * D + 3 * H },
        // Names a role and a project, no decision, no ask.
        { _id: "cm_root2", team_id: TEAM, channel_id: "chat_channels_1", user_id: MATE, content: "@growth is on Growth this week", created_at: NOW - 4 * D },
        // Small talk: not for the reviewer.
        { _id: "cm_root3", team_id: TEAM, channel_id: "chat_channels_1", user_id: MATE, content: "lunch", created_at: NOW - 3 * D },
        // An agent's own line decides nothing.
        { _id: "cm_root4", team_id: TEAM, channel_id: "chat_channels_1", user_id: ME, author_kind: "agent", content: "We decided to ship.", created_at: NOW - 2 * D },
        // A private channel the caller is not in, and a direct message: never.
        { _id: "cm_priv", team_id: TEAM, channel_id: PRIV, user_id: MATE, content: "We decided to fire everyone?", created_at: NOW - D },
        { _id: "cm_dm", team_id: TEAM, channel_id: "chat_channels_dm", user_id: MATE, content: "Can you decide?", created_at: NOW - D },
        // A person states the company's priorities, weeks back; an agent, a private channel and a direct message state goals nobody reads.
        { _id: "cm_goal", team_id: TEAM, channel_id: "chat_channels_1", user_id: MATE, content: "Core initiatives:\n- Make revenue\n- Grow the funnel", created_at: NOW - 20 * D },
        { _id: "cm_goal_agent", team_id: TEAM, channel_id: "chat_channels_1", user_id: ME, author_kind: "agent", content: "The goal is inbox zero.", created_at: NOW - 19 * D },
        { _id: "cm_goal_priv", team_id: TEAM, channel_id: PRIV, user_id: MATE, content: "Our real target is an exit.", created_at: NOW - 18 * D },
        { _id: "cm_goal_dm", team_id: TEAM, channel_id: "chat_channels_dm", user_id: MATE, content: "My goal is a raise.", created_at: NOW - 18 * D },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW, goalAsk);
    expect(r.channels.map((c: any) => c.name)).toEqual(["general", "me-mate"]);
    expect(r.said.calls).toEqual([
      { id: "cl-7", title: "Quick sync", started_at: NOW - 6 * H, ended_at: NOW - 6 * H + 120_000, participants: ["Me", "Mate"], summary: null, summary_status: "skipped", action_items: [], lines: [
        { at: NOW - 6 * H + 1000, by: "Me", line: "Morning. Let's drop the ads this month." },
        { at: NOW - 6 * H + 6000, by: "Mate", line: "Can you tell the growth lead?" },
      ] },
      { id: "cl-1", title: "Pricing huddle", started_at: NOW - 2 * D, ended_at: NOW - 2 * D + H, participants: ["Me", "Mate"], summary: "Agreed to raise the price.", summary_status: null, action_items: ["Me: update the page"] },
    ]);
    expect(r.said.chat).toEqual([
      { channel: "#general", at: NOW - 4 * D, by: "Mate", line: "@growth is on Growth this week", why: ["named"], replies: [] },
      { channel: "#general", at: NOW - 5 * D, by: "Me", line: "We decided to drop the old funnel.", why: ["decided", "asked"], replies: [{ at: NOW - 5 * D + H, by: "Mate", line: "Can you own the migration?" }] },
    ]);
    expect(r.said.truncated).toBe(false);
    // The goals people stated: the written line first, then the call's own turn, joined, with where to read it.
    expect(r.said.goals).toEqual({ truncated: false, lines: [
      { at: NOW - 20 * D, by: "Mate", line: "Core initiatives:\n- Make revenue\n- Grow the funnel", where: "#general", kind: "chat" },
      { at: NOW - 2 * D + 1000, by: "Mate", line: "Our goal is 250 dollars or less per introduction.", where: "cl-1", kind: "call" },
    ] });
    // A personal workspace reads no team chat and no calls.
    const mine = await computeAnalysisInputs(ctxOf(db), ME as any, undefined, NOW, goalAsk);
    expect(mine.said).toEqual({ calls: [], chat: [], truncated: false, goals: { lines: [], truncated: false } });
  });

  // The reviewer proposes a hire only from what the hire form could carry out (org-hire.md H3).
  test("templates: the hireable catalog, one line each with the release a hire pins; a release with no files and another workspace's template are not there", async () => {
    const release = (version: string, digest: string, storage_id?: string) => ({ latest: { version, digest }, releases: [{ version, digest, status: "canary", published_at: 1, ...(storage_id ? { storage_id } : {}) }], manifest: { routines: [] } });
    const db = fixtures({
      org_templates: [
        { _id: "ot1", template_id: "eng-lead", workspace: "codecast", name: "Engineering Lead", description: `Leads one  project.\n${"x".repeat(ANALYSIS_CAPS.template_description_chars)}`, ...release("1.1.0", "a".repeat(64), "st1") },
        { _id: "ot2", template_id: "ours", workspace: WS, name: "Ours", description: "Our own role", ...release("0.2.0", "b".repeat(64), "st2") },
        { _id: "ot3", template_id: "no-files", workspace: "codecast", name: "No files", description: "Published without a snapshot", ...release("1.0.0", "c".repeat(64)) },
        { _id: "ot4", template_id: "theirs", workspace: `user:${OUTSIDER}`, name: "Theirs", description: "Another workspace's", ...release("1.0.0", "d".repeat(64), "st4") },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.templates).toEqual([
      { id: "ours", name: "Ours", description: "Our own role", version: "0.2.0", digest: "b".repeat(64), status: "canary" },
      { id: "eng-lead", name: "Engineering Lead", description: `${`Leads one project. ${"x".repeat(ANALYSIS_CAPS.template_description_chars)}`.slice(0, ANALYSIS_CAPS.template_description_chars)}...`, version: "1.1.0", digest: "a".repeat(64), status: "canary" },
    ]);
    expect(r.truncated.templates).toBe(false);
    // A personal workspace sees Codecast's only.
    expect((await computeAnalysisInputs(ctxOf(db), ME as any, undefined, NOW)).templates.map((t) => t.id)).toEqual(["eng-lead"]);
  });

  test("said stops at its byte budget, newest threads first, and says so", async () => {
    const many = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => f(i));
    // One channel's read (the cap) at the line cap is under the budget; four are not.
    const db = fixtures({
      chat_channels: many(4, (c) => ({ _id: `chat_channels_${c}`, team_id: TEAM, name: `room${c}`, kind: "public", created_by: ME, created_at: 1, updated_at: 1 })),
      chat_messages: many(4 * ANALYSIS_CAPS.messages_per_channel, (i) => ({ _id: `cm_${i}`, team_id: TEAM, channel_id: `chat_channels_${i % 4}`, user_id: ME, content: `We decided to ${"x".repeat(ANALYSIS_CAPS.said_line_chars * 4)} ${i}`, created_at: NOW - i * H })),
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.said.truncated).toBe(true);
    expect(r.said.chat.length).toBeGreaterThan(0);
    expect(r.said.chat.length).toBeLessThan(4 * ANALYSIS_CAPS.messages_per_channel);
    expect(r.said.chat[0].at).toBe(NOW);
    expect(JSON.stringify(r.said).length).toBeLessThanOrEqual(ANALYSIS_CAPS.said_bytes + 200);
  });

  // Union, 2026-09-20: ranked by helpers alone, the list held the largest finished
  // A seated session is the role, not a candidate: the role row names it.
  test("a role row names the session that is its seat, and that session leaves the long running list", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, updated_at: NOW - H, created_at: 1, message_count: 10 };
    const db = fixtures({
      org_roles: [{ _id: "org_roles_g", team_id: TEAM, workspace: WS, short_id: "or-1", handle: "growth", name: "Market growth mandate", status: "active", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, caps: { hands_per_day: 2, wakes_per_day: 8, tokens_per_day: 100000 }, created_at: 1, updated_at: 1 }],
      conversations: [
        { ...base, _id: "conversations_seat", short_id: "jxseat", title: "Market growth mandate", started_at: NOW - 40 * D, standing_role_id: "org_roles_g" },
        { ...base, _id: "conversations_old", short_id: "jxold", title: "Another long job", started_at: NOW - 30 * D },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.org.roles.find((x: any) => x.handle === "growth").seat).toEqual({ session: "jxseat", title: "Market growth mandate" });
    expect(r.sessions.long_running.rows.map((s: any) => s.short_id)).toEqual(["jxold"]);
  });

  // A weekly job is parked six days in seven and the scan reads active rows only.
  test("a session a live routine wakes is listed even when the scan skipped it (parked between wakes, or dismissed), with helpers unknown", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, updated_at: NOW - H, created_at: 1, message_count: 10 };
    const db = fixtures({
      conversations: [
        { ...base, _id: "conversations_old", short_id: "jxold", title: "Market growth mandate", started_at: NOW - 34 * D },
        // Parked: its process ended after the last weekly run, so status is not active and the scan skips it.
        { ...base, _id: "conversations_weekly", short_id: "jxweekly", title: "Weekly blog posts", status: "completed", started_at: NOW - 40 * D, updated_at: NOW - 3 * D, message_count: 700 },
        // Dismissed from the inbox by a person who reviewed the loop: skipped by the scan too.
        { ...base, _id: "conversations_quiet", short_id: "jxquiet", title: "Ads campaign", inbox_dismissed_at: NOW - 5 * D, started_at: NOW - 44 * D, message_count: 2800 },
        // Another team's routine session: never ours.
        { ...base, _id: "conversations_other", short_id: "jxother", team_id: "teams_other", title: "Their job", status: "completed", started_at: NOW - 40 * D },
      ],
      agent_tasks: [
        { _id: "agent_tasks_w", user_id: ME, short_id: "tr-10", title: "Weekly post", originating_conversation_id: "conversations_weekly", schedule_type: "recurring", interval_ms: 7 * D, status: "scheduled", run_at: NOW + D },
        { _id: "agent_tasks_q", user_id: ME, short_id: "tr-11", title: "Ads check", originating_conversation_id: "conversations_quiet", schedule_type: "recurring", interval_ms: 3 * D, status: "scheduled", run_at: NOW + D },
        { _id: "agent_tasks_o", user_id: OUTSIDER, short_id: "tr-12", title: "Theirs", originating_conversation_id: "conversations_other", schedule_type: "recurring", interval_ms: D, status: "scheduled", run_at: NOW + D },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    const rows = r.sessions.long_running.rows;
    expect(rows.map((s: any) => s.short_id)).toEqual(["jxquiet", "jxweekly", "jxold"]);
    expect(rows[1]).toMatchObject({ title: "Weekly blog posts", helpers: null, scanned: false, routines: [{ short_id: "tr-10", title: "Weekly post", schedule: "recurring", every_ms: 7 * D }] });
    expect(rows[2].scanned).toBeUndefined();
  });

  // A seated session's limit is sized on what it spends, so its row carries
  // the last week's use in the unit the caps count, and says what it covers.
  test("a long running row carries its measured use for the week: input plus output tokens and model calls a day, the days covered, and not counted when no message carries usage", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, updated_at: NOW - H, created_at: 1, message_count: 10 };
    const usage = (n: number) => ({ input_tokens: 100 * n, output_tokens: 10 * n, cache_read_input_tokens: 5000 });
    const db = fixtures({
      conversations: [
        { ...base, _id: "conversations_old", short_id: "jxold", title: "Market growth mandate", started_at: NOW - 34 * D },
        // Started three days ago and a week old by age? No: two weeks old, so listed; its messages carry no usage block (another backend).
        { ...base, _id: "conversations_codex", short_id: "jxcodex", title: "Codex worker", agent_type: "codex", started_at: NOW - 14 * D, message_count: 5 },
      ],
      messages: [
        { _id: "messages_1", conversation_id: "conversations_old", role: "user", content: "Steer the funnel.", timestamp: NOW - 6 * D },
        { _id: "messages_2", conversation_id: "conversations_old", role: "assistant", content: "Pass one.", timestamp: NOW - 6 * D + H, usage: usage(1) },
        { _id: "messages_3", conversation_id: "conversations_old", role: "assistant", content: "Pass two.", timestamp: NOW - 2 * D, usage: usage(2) },
        { _id: "messages_4", conversation_id: "conversations_old", role: "assistant", content: "Pass three.", timestamp: NOW - H, usage: usage(3) },
        // Outside the week: never counted.
        { _id: "messages_5", conversation_id: "conversations_old", role: "assistant", content: "Old.", timestamp: NOW - 9 * D, usage: usage(9) },
        { _id: "messages_6", conversation_id: "conversations_codex", role: "user", content: "Fix the build.", timestamp: NOW - D },
        { _id: "messages_7", conversation_id: "conversations_codex", role: "assistant", content: "Done.", timestamp: NOW - D + H },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    const rows = r.sessions.long_running.rows;
    expect(rows.map((s: any) => s.short_id).sort()).toEqual(["jxcodex", "jxold"]);
    // The internal id served only the read; a seat is named by its short id.
    expect(rows.every((s: any) => s.id === undefined)).toBe(true);
    const old = rows.find((s: any) => s.short_id === "jxold");
    expect(old.use_7d).toEqual({ days: 7, tokens: 660, calls: 3, per_day: { tokens: 94, calls: 0.4 }, counted: true, messages_read: 4, truncated: false });
    const codex = rows.find((s: any) => s.short_id === "jxcodex");
    expect(codex.use_7d).toEqual({ days: 7, tokens: 0, calls: 0, per_day: { tokens: 0, calls: 0 }, counted: false, messages_read: 2, truncated: false });
  });

  test("measured use covers the days it can: a session younger than the week, and a session read at the cap", () => {
    const D = 24 * H;
    // Three days old: the figure is over three days, not seven.
    expect(sessionUseOf([{ timestamp: NOW - 2 * D, usage: { input_tokens: 300, output_tokens: 0 } }], NOW - 3 * D, NOW)).toMatchObject({ days: 3, tokens: 300, per_day: { tokens: 100 } });
    // At the cap, the newest rows span two days: the figure covers those two, and says it was cut.
    const rows = Array.from({ length: 4 }, (_, i) => ({ timestamp: NOW - i * 12 * H, usage: { input_tokens: 50, output_tokens: 0 } }));
    expect(sessionUseOf(rows, NOW - 30 * D, NOW, 4)).toMatchObject({ days: 2, tokens: 200, per_day: { tokens: 100 }, truncated: true, messages_read: 4 });
  });

  // jobs and left out the session a routine wakes every day.
  test("long running sessions rank by evidence of a standing purpose: a live routine, then this week's activity, a pinned state, helpers", async () => {
    const D = 24 * H;
    const base = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", is_private: false, created_at: 1, message_count: 10, started_at: NOW - 30 * D };
    const helper = (parent: string, n: number) => ({ ...base, _id: `conversations_h_${parent}_${n}`, short_id: `jxh${parent}${n}`, title: "helper", started_at: NOW - D, updated_at: NOW - D, parent_conversation_id: `conversations_${parent}`, is_subagent: true });
    const db = fixtures({
      conversations: [
        // A finished job: many helpers, quiet for three weeks, no routine.
        { ...base, _id: "conversations_big", short_id: "jxbig", title: "Networks", updated_at: NOW - 20 * D, message_count: 1800 },
        ...[1, 2, 3].map((n) => helper("big", n)),
        // Active this week with a pinned state and no routine.
        { ...base, _id: "conversations_recent", short_id: "jxrecent", title: "Eval suite overhaul", updated_at: NOW - D, thread_state: "Making the suite green" },
        // A routine wakes it every day; no helpers at all.
        { ...base, _id: "conversations_routine", short_id: "jxroutine", title: "Cold email optimizer", updated_at: NOW - H, thread_state: "Monday tells us what it cost" },
      ],
      agent_tasks: [
        { _id: "agent_tasks_r", user_id: ME, short_id: "tr-1", title: "Daily reply rate monitor", originating_conversation_id: "conversations_routine", schedule_type: "recurring", interval_ms: D, status: "scheduled", run_at: NOW + H },
        { _id: "agent_tasks_p", user_id: ME, short_id: "tr-2", title: "Paused", originating_conversation_id: "conversations_big", schedule_type: "recurring", interval_ms: D, status: "paused", run_at: NOW + H },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.sessions.long_running.rows.map((s: any) => s.short_id)).toEqual(["jxroutine", "jxrecent", "jxbig"]);
    expect(r.sessions.long_running.rows[0].routines).toEqual([{ short_id: "tr-1", title: "Daily reply rate monitor", schedule: "recurring", every_ms: D }]);
    expect(r.sessions.long_running.rows[2]).toMatchObject({ helpers: 3, routines: [] });
  });

  test("stated goal candidates: members' answered decisions and the plans' recorded decisions, highest signal first", async () => {
    const db = fixtures({
      session_decisions: [
        { _id: "sd_ans", conversation_id: S1, session_id: "s1", user_id: ME, team_id: TEAM, short_id: "sd-2", question: "How should the buy budget split?", options: [{ label: "Rank by expected fee" }, { label: "Even split" }], status: "answered", answer_index: 0, answer_text: "breadth gets about 20%", resolved_by: ME, resolved_at: NOW - 2 * D, answered_by: { kind: "user", id: ME }, created_at: NOW - 3 * D },
        // A role's policy answered it, it is still open, it is old, and a teammate's private session asked it: none is a person's direction the caller can read.
        { _id: "sd_policy", conversation_id: S1, session_id: "s1", user_id: ME, team_id: TEAM, short_id: "sd-3", question: "Auto?", options: [{ label: "Yes" }], status: "answered", answer_index: 0, resolved_at: NOW - D, answered_by: { kind: "policy", id: "x" }, created_at: NOW - D },
        { _id: "sd_open", conversation_id: S1, session_id: "s1", user_id: ME, team_id: TEAM, short_id: "sd-4", question: "Open?", options: [{ label: "Yes" }], status: "pending", created_at: NOW - D },
        { _id: "sd_old", conversation_id: S1, session_id: "s1", user_id: ME, team_id: TEAM, short_id: "sd-5", question: "Old?", options: [{ label: "Yes" }], status: "answered", answer_index: 0, resolved_by: ME, resolved_at: NOW - 40 * D, created_at: NOW - 41 * D },
        { _id: "sd_priv", conversation_id: "conversations_s2", session_id: "s2", user_id: MATE, team_id: TEAM, short_id: "sd-6", question: "Private?", options: [{ label: "Yes" }], status: "answered", answer_index: 0, resolved_by: MATE, resolved_at: NOW - D, created_at: NOW - D },
      ],
      plans: [
        { _id: PLAN, user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "pl-1", title: "Launch", status: "active", goal: "Ship it", created_at: 1, updated_at: NOW - 3 * H, entries: [
          { type: "decision", timestamp: NOW - D, content: "Breadth gets 20% of the budget", rationale: "fee is the objective", author: "Me" },
          { type: "progress", timestamp: NOW - D, content: "Merged ct-2" },
          { type: "decision", timestamp: NOW - 50 * D, content: "Too old" },
        ], decision_log: [{ timestamp: NOW - 3 * D, decision: "Cold calls wait on screening" }] },
      ],
    });
    const plans = (await readWorkRows(pagesInProcess(ctxOf(db), { userId: ME as any, teamId: TEAM }), NOW, new GapLog())).plans!;
    const read = joinGoalReads(await Promise.all(goalSources(plans, []).map((source) => readGoalSource(ctxOf(db), ME as any, TEAM, NOW, source))));
    expect(read.candidates.filter((c) => c.kind === "decision" || c.kind === "plan")).toEqual([
      { kind: "decision", at: NOW - 2 * D, by: "Me", where: "sd-2", text: "Asked: How should the buy budget split?\nAnswered: Rank by expected fee: breadth gets about 20%" },
      { kind: "plan", at: NOW - D, by: "Me", where: "pl-1", text: "Breadth gets 20% of the budget\nWhy: fee is the objective" },
      { kind: "plan", at: NOW - 3 * D, by: "Me", where: "pl-1", text: "Cold calls wait on screening" },
    ]);
    // A long running session's opening brief joins after them, before chat and calls.
    const goals = await readStatedGoals(read, [{ id: "c", short_id: "jxlong", owner: "Mate", started_at: NOW - 9 * D, first_message: "Own the goal: every listing gets a buyer in a week." }], "Acme", goalAsk);
    expect(goals.lines.map((l) => l.where)).toEqual(["jxlong"]);
  });

  test("unplaced: a plan with no project counts the work agents filed under it (Union pl-1048, 2026-11-18)", async () => {
    const agentTask = (n: number, status: string) => ({ _id: `tasks_a${n}`, user_id: ME, team_id: TEAM, workspace: WS, plan_id: "plans_loose", short_id: `ct-a${n}`, source: "agent", triage_status: "active", title: `Agent step ${n}`, task_type: "task", status, created_at: NOW - D, updated_at: NOW - H });
    const db = fixtures({
      plans: [
        { _id: PLAN, user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "pl-1", title: "Launch", status: "active", created_at: 1, updated_at: NOW - 3 * H },
        { _id: "plans_loose", user_id: ME, team_id: TEAM, workspace: WS, short_id: "pl-2", title: "Remove the extraction layer", status: "active", created_at: NOW - D, updated_at: NOW - H, current_session_id: S1 },
      ],
      tasks: [
        agentTask(1, "open"), agentTask(2, "in_progress"), agentTask(3, "done"), agentTask(4, "dropped"),
        // A mined suggestion is nobody's claim: not counted.
        { ...agentTask(5, "open"), triage_status: "suggested" },
      ],
    });
    const u = await readUnplaced(ctxOf(db), ME as any, TEAM, NOW);
    expect(u.plans.map((p) => [p.short_id, p.open_tasks, p.done_tasks, p.driver?.short_id])).toEqual([["pl-2", 2, 1, "jx1"]]);
  });

  test("the org slice takes the work slice's small handoff and never reads tasks; every list says when it was cut", async () => {
    const ctx = ctxOf(fixtures());
    const whole = await computeAnalysisInputs(ctx, ME as any, TEAM, NOW, goalAsk);
    const work = await computeAnalysisWork(ctx, ME as any, TEAM, NOW);
    expect(work.handoff.latest_event).toBe(NOW - H);
    const org = await computeAnalysisOrg(ctx, ME as any, TEAM, NOW, JSON.parse(JSON.stringify(work.handoff)), null);
    expect(org.org).toEqual(whole.org);
    expect(whole.unread).toEqual([]);
    expect(whole.cut).toEqual([]);
    expect(Object.keys(whole.truncated).sort()).toEqual(["docs", "insights", "plans", "projects", "tasks", "templates"]);
    // The activity block is its own reading (S9): areas, people and stale lists.
    expect(whole.activity).toBeDefined();
    expect(Object.keys(whole.activity!.stale).sort()).toEqual(["plans", "projects", "tasks"]);
  });

  test("every list at its cap still answers, and each floor is reported", async () => {
    const many = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => f(i));
    const db = fixtures({
      projects: many(ANALYSIS_CAPS.projects + 5, (i) => ({ _id: `projects_c${i}`, user_id: ME, team_id: TEAM, workspace: WS, title: `P${i}`, status: "active", created_at: 1, updated_at: NOW - i })),
      plans: many(ANALYSIS_CAPS.plans + 5, (i) => ({ _id: `plans_c${i}`, user_id: ME, team_id: TEAM, workspace: WS, project_id: `projects_c${i % 10}`, short_id: `pl-${i}`, title: `Plan ${i}`, status: "active", created_at: 1, updated_at: NOW - i })),
      tasks: many(ANALYSIS_CAPS.tasks + 5, (i) => ({ _id: `tasks_c${i}`, user_id: ME, team_id: TEAM, workspace: WS, project_id: `projects_c${i % 10}`, plan_id: `plans_c${i % 20}`, short_id: `ct-${i}`, title: `T${i}`, task_type: "task", status: i % 3 ? "open" : "done", priority: "medium", created_at: 1, updated_at: NOW - i })),
      docs: many(ANALYSIS_CAPS.docs + 5, (i) => ({ _id: `docs_c${i}`, user_id: ME, team_id: TEAM, workspace: WS, title: `D${i}`, content: "x".repeat(2000), doc_type: i % 2 ? "note" : "design", created_at: 1, updated_at: NOW - i })),
      session_insights: many(ANALYSIS_CAPS.insights + 5, (i) => ({ _id: `si_c${i}`, conversation_id: S1, team_id: TEAM, actor_user_id: ME, source: "idle", generated_at: NOW - i * 1000, summary: "x", outcome_type: "shipped", themes: ["t"] })),
      chat_channels: many(ANALYSIS_CAPS.channels + 5, (i) => ({ _id: `chat_channels_c${i}`, team_id: TEAM, name: `c${i}`, created_at: 1 })),
      chat_messages: many(ANALYSIS_CAPS.messages_per_channel + 5, (i) => ({ _id: `cm_c${i}`, channel_id: "chat_channels_c0", user_id: ME, content: "hi", created_at: NOW - i * 1000 })),
      session_decisions: many(ANALYSIS_CAPS.decisions + 5, (i) => ({ _id: `sd_c${i}`, conversation_id: S1, session_id: "s1", user_id: ME, short_id: `sd-${i}`, question: "?", options: [{ label: "a" }, { label: "b" }], blocking: true, status: "pending", category: "approach", created_at: NOW - i * 1000 })),
      bucket_assignments: many(ANALYSIS_CAPS.assignments + 5, (i) => ({ _id: `ba_c${i}`, user_id: ME, conversation_id: S1, bucket_id: "inbox_buckets_1" })),
      org_templates: many(ANALYSIS_CAPS.templates + 5, (i) => ({ _id: `ot_c${i}`, template_id: `t${i}`, workspace: "codecast", name: `T${i}`, description: "x", latest: { version: "1.0.0", digest: "a".repeat(64) }, releases: [{ version: "1.0.0", digest: "a".repeat(64), status: "stable", storage_id: "st", published_at: 1 }], manifest: { routines: [] } })),
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.truncated).toEqual({ projects: true, plans: true, tasks: true, docs: true, insights: true, templates: true });
    expect(r.templates).toHaveLength(ANALYSIS_CAPS.templates);
    expect(r.projects.length).toBe(ANALYSIS_CAPS.projects);
    expect(r.plans.length).toBe(ANALYSIS_CAPS.plans);
    // Tasks are read per status (every open row) plus the window's changes,
    // so the total is not one cap; the floor is reported per slice.
    expect(r.tasks.total).toBeGreaterThanOrEqual(ANALYSIS_CAPS.tasks);
    expect(r.tasks.truncated).toBe(true);
    expect(Object.values(r.docs_by_type).reduce((a, b) => a + b, 0)).toBe(ANALYSIS_CAPS.docs);
    expect(r.insights.total).toBe(ANALYSIS_CAPS.insights);
    expect(r.channels.length).toBe(ANALYSIS_CAPS.channels);
    expect(r.channels.find((c) => c.name === "c0")!.messages_30d).toBe(ANALYSIS_CAPS.messages_per_channel);
    expect(r.decisions_open_by_category.approach).toBe(ANALYSIS_CAPS.decisions);
    expect(r.labels).toEqual([{ name: "growth", count: ANALYSIS_CAPS.assignments }]);
  });

  test("the per list caps hold", async () => {
    const many = Array.from({ length: ANALYSIS_CAPS.projects + 20 }, (_, i) => ({
      _id: `projects_m${i}`, user_id: ME, team_id: TEAM, workspace: WS, title: `P${i}`, status: "active", created_at: 1, updated_at: NOW - i,
    }));
    const db = fixtures({ projects: many });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    expect(r.projects.length).toBe(ANALYSIS_CAPS.projects);
    expect(r.truncated).toMatchObject({ projects: true, tasks: false });
  });

  describe("a role's clock past the lists' caps", () => {
    const own = { user_id: ME, team_id: TEAM, workspace: WS };
    const many = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => f(i));
    const role = (handle: string, scope: any) => ({ _id: `org_roles_${handle}`, short_id: `or-${handle}`, scope_type: "team", team_id: TEAM, host_user_id: ME, name: handle, handle, scope: { project_ids: [], plan_ids: [], ...scope }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 });
    const project = (id: string, over: any = {}) => ({ _id: id, ...own, title: id, status: "active", created_at: 1, updated_at: 1, ...over });
    const plan = (id: string, over: any = {}) => ({ _id: id, ...own, short_id: id, title: id, status: "done", created_at: 1, updated_at: NOW - 200 * D, ...over });
    const work = (id: string, over: any = {}) => ({ _id: id, ...own, short_id: id, source: "human", title: id, task_type: "task", status: "open", priority: "medium", created_at: 1, updated_at: NOW - D, ...over });
    const SECTION = "when each role's scope last moved";
    const read = async (extra: Record<string, any[]>) => {
      const r = await computeAnalysisInputs(ctxOf(fixtures({ conversations: [], ...extra })), ME as any, TEAM, NOW, goalAsk);
      return { r, of: (handle: string): any => r.org.roles.find((x) => x.handle === handle)!, clocks: r.unread.filter((u) => u.section === SECTION) };
    };

    test("a project, and closed plans, that the capped lists leave out still count: read by id in this workspace", async () => {
      const { r, of, clocks } = await read({
        // The newest are read first, so the oldest falls off each list.
        projects: [project("projects_first"), project("projects_theirs", { user_id: MATE, workspace: `user:${MATE}` }), ...many(ANALYSIS_CAPS.projects, (i) => project(`projects_n${i}`))],
        plans: [plan("plans_named"), plan("plans_under", { project_id: "projects_n1" }), ...many(ANALYSIS_CAPS.plans, (i) => plan(`plans_n${i}`))],
        tasks: [work("ct-a", { project_id: "projects_first" }), work("ct-b", { plan_id: "plans_named", updated_at: NOW - 2 * D }), work("ct-c", { plan_id: "plans_under", updated_at: NOW - 3 * D }), work("ct-d", { project_id: "projects_theirs" })],
        org_roles: [role("first", { project_ids: ["projects_first"] }), role("named", { plan_ids: ["plans_named"] }), role("under", { project_ids: ["projects_n1"] }), role("theirs", { project_ids: ["projects_theirs"] })],
      });
      expect(r.truncated).toMatchObject({ projects: true, plans: true, tasks: false });
      expect([of("first").last_scope_event_at, of("first").idle]).toEqual([NOW - D, false]);
      expect([of("named").last_scope_event_at, of("named").idle]).toEqual([NOW - 2 * D, false]);
      expect([of("under").last_scope_event_at, of("under").idle]).toEqual([NOW - 3 * D, false]);
      // A project of another workspace gives the role nothing.
      expect([of("theirs").last_scope_event_at, of("theirs").idle]).toEqual([null, true]);
      expect(clocks).toEqual([]);
    });

    test("a plan changed in the window counts even when it is closed and older than the newest ones", async () => {
      const { of } = await read({
        plans: [plan("plans_closed", { project_id: P, updated_at: NOW - 2 * D }), ...many(ANALYSIS_CAPS.plans, (i) => plan(`plans_n${i}`))],
        tasks: [], org_roles: [role("growth", { project_ids: [P] })],
      });
      expect([of("growth").last_scope_event_at, of("growth").idle]).toEqual([NOW - 2 * D, false]);
    });

    for (const [what, busy] of [
      ["changed tasks", { tasks: many(ANALYSIS_CAPS.tasks + 1, (i) => work(`ct-n${i}`, { project_id: P, status: "done", updated_at: NOW - i * 1000 })) }],
      ["changed plans", { tasks: [], plans: many(ANALYSIS_CAPS.open_plans + 1, (i) => plan(`plans_n${i}`, { project_id: P, updated_at: NOW - i * 1000 })) }],
    ] as const) {
      test(`with the ${what} cut before the idle limit, a quiet role is named as unknown and never called idle`, async () => {
        const { of, clocks } = await read({ ...busy, org_roles: [role("busy", { project_ids: [P] }), role("quiet", { project_ids: [Q] })] });
        expect([of("busy").last_scope_event_at, of("busy").idle]).toEqual([NOW, false]);
        for (const k of ["idle", "idle_days", "last_scope_event_at"]) expect(of("quiet")).not.toHaveProperty(k);
        expect(clocks).toEqual([{ section: SECTION, reason: expect.stringMatching(/ @quiet$/) }]);
      });
    }

    test("a cut that reaches past the idle limit leaves the clock standing", async () => {
      const { r, of, clocks } = await read({ tasks: many(ANALYSIS_CAPS.tasks + 1, (i) => work(`ct-n${i}`, { project_id: P, status: "done", updated_at: NOW - 20 * D - i })), org_roles: [role("quiet", { project_ids: [Q] })] });
      expect(r.truncated.tasks).toBe(true);
      expect(of("quiet").idle).toBe(true);
      expect(clocks).toEqual([]);
    });
  });

  test("a plan's window progress counts top level tasks only", async () => {
    const t = (id: string, over: any = {}) => ({ _id: id, user_id: ME, team_id: TEAM, workspace: WS, plan_id: PLAN, short_id: id, source: "human", title: id, task_type: "task", status: "open", priority: "medium", created_at: 1, updated_at: NOW - H, ...over });
    const work = await computeAnalysisWork(ctxOf(fixtures({ tasks: [t("tasks_top"), t("tasks_step", { parent_id: "tasks_top", status: "done" })] })), ME as any, TEAM, NOW);
    expect(work.plans.find((p) => p.id === PLAN)!.progress).toMatchObject({ total: 1, done: 0, source: "window" });
  });

  test("a call's words are read only while the caller may read it: unshared or moved after its id was found, it is gone", async () => {
    const call = (over: any = {}) => ({ _id: "transcripts_1", team_id: TEAM, room_key: "rec:abcdefgh-1", rec_shared: true, started_by: MATE, status: "ended", short_id: "cl-1", title: "Weekly", started_at: NOW - H, participants: [{ id: MATE, name: "Mate" }], last_seq: 1, ...over });
    const segment = { _id: "transcript_segments_1", transcript_id: "transcripts_1", seq: 1, speaker_id: MATE, speaker_name: "Mate", text: "We decided to drop the paid ads and put the whole budget into referrals from now on.", t0: 0, t1: 1 };
    const read = async (over: any) => {
      const ctx = ctxOf(fixtures({ transcripts: [call(over)], transcript_segments: [segment], recordings: [] }));
      const said = await readSaid(ctx, ME as any, TEAM, ["transcripts_1" as any], [], []);
      const goals = await readGoalSource(ctx, ME as any, TEAM, NOW, { from: "calls", calls: ["transcripts_1" as any] });
      return [said.calls.length, goals.candidates.length];
    };
    expect(await read({})).toEqual([1, 1]);
    expect(await read({ rec_shared: false })).toEqual([0, 0]);
    expect(await read({ team_id: "teams_other" })).toEqual([0, 0]);
  });

  test("commits left out are counted only when the read reached past the window", async () => {
    const commits = (n: number, at: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ _id: `commits_${i}`, team_id: TEAM, repository: "acme/growth", sha: `s${i}`, message: "x", timestamp: at(i), files: [] }));
    const cutOf = async (rows: any[], cap: number) => {
      const gaps = new GapLog();
      await readRepoCommits(pagesInProcess(ctxOf(fixtures({ commits: rows })), { userId: ME as any, teamId: TEAM }), ["acme/growth"], NOW, gaps, undefined, cap);
      return gaps.cut.find((c) => c.section.startsWith("activity of"));
    };
    const kept = ANALYSIS_CAPS.activity_commits_per_repo;
    expect(await cutOf(commits(kept + 20, (i) => NOW - i), kept + 10)).toEqual({ section: "activity of acme/growth (30 days of commits)", read: kept });
    expect(await cutOf(commits(kept + 20, (i) => (i < kept + 5 ? NOW - i : NOW - 40 * D - i)), kept + 10)).toEqual({ section: "activity of acme/growth (30 days of commits)", read: kept, left_out: 5 });
  });

  test("a personal workspace reads only the caller's rows; a non member sees nothing of the team", async () => {
    const db = fixtures();
    const personal = await computeAnalysisInputs(ctxOf(db), OUTSIDER as any, undefined, NOW);
    expect(personal.projects.map((p) => p.title)).toEqual(["Secret"]);
    expect(personal.members.map((m) => m.name)).toEqual(["Outsider"]);
    expect(personal.channels).toEqual([]);
    await expect(computeAnalysisInputs(ctxOf(db), OUTSIDER as any, TEAM, NOW)).rejects.toThrow();
  });

  test("role health: idle when its scope had no event in 14 days, overlaps and wakes at the cap", async () => {
    const db = fixtures({
      org_roles: [
        { _id: "org_roles_1", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth lead", handle: "growth", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", anchor_id: "anchors_g", caps: { hands_per_day: 6, wakes_per_day: 2, tokens_per_day: 1 }, created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "org_roles_2", short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Also growth", handle: "growth2", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "org_roles_3", short_id: "or-3", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Billing lead", handle: "billing", scope: { project_ids: [Q], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      ],
      anchors: [{ _id: "anchors_g", team_id: TEAM, host_user_id: ME, bot_user_id: ME, org_role_id: "org_roles_1", conversation_id: "conv_g", status: "active" }],
      messages: [
        { _id: "mw1", conversation_id: "conv_g", role: "user", content: "hi", nav_prompt: true, timestamp: NOW - H },
        { _id: "mw2", conversation_id: "conv_g", role: "user", content: "hi", nav_prompt: true, timestamp: NOW - 2 * H },
      ],
    });
    const r = await computeAnalysisInputs(ctxOf(db), ME as any, TEAM, NOW);
    const growth = r.org.roles.find((x) => x.handle === "growth")!;
    expect(growth.idle).toBe(false);
    expect(growth.wakes_7d).toMatchObject({ total: 2, days_at_cap: 1 });
    expect(growth.overlaps).toEqual([{ handle: "growth2", projects: 1, plans: 0 }]);
    // Billing owns a project with no task, plan, doc or visible session: the
    // scope feed has no row for it, so the role reads idle.
    const billing = r.org.roles.find((x) => x.handle === "billing")!;
    expect(billing).toMatchObject({ idle: true, last_scope_event_at: null, idle_days: null });
    expect(r.org.projects_without_role).toEqual([]);
  });
});

// A fake stack: one role proposal answered "create", one answered "create with
// changes", one skipped, one still pending.
function proposalDecision(id: string, short: string, proposal: any, answer: { status: "answered" | "pending"; answer_index?: number; answer_text?: string }) {
  return {
    _id: id, conversation_id: S1, session_id: "s1", user_id: ME, short_id: short,
    question: `Create ${proposal.name ?? proposal.handle ?? "projects"}?`,
    context_md: `Why: evidence.\n\n${orgProposalBlock(proposal)}`,
    options: [{ label: "Create as proposed" }, { label: "Create with changes" }, { label: "Skip" }],
    blocking: true, stack_id: STACK, created_at: NOW - H,
    ...(answer.status === "answered" ? { answered_by: { kind: "user", id: ME } } : {}),
    ...answer,
  };
}

describe("cast org apply", () => {
  test("an explicit personal stack never inherits the asking session's team", async () => {
    const db = fixtures({
      decision_stacks: [{ _id: STACK, short_id: "ds-1", title: "Personal CMO", scope_user_id: ME, owner_user_id: ME, decision_ids: [], policy: {}, status: "open", created_at: NOW, updated_at: NOW }],
      projects: [{ _id: P, user_id: ME, workspace: `user:${ME}`, short_id: "pr-1", title: "Personal product", status: "active", created_at: 1, updated_at: NOW }],
      session_decisions: [proposalDecision("sd_personal", "sd-90", { kind: "role", name: "Personal CMO", handle: "personal-cmo", scope: { projects: ["pr-1"] } }, { status: "answered", answer_index: 0 })],
    });
    const result = await performApplyDecision(ctxOf(db), ME as any, "sd-90", { provision: false });
    expect(result.status).toBe("applied");
    const roles = await db.query("org_roles").collect();
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({ scope_type: "user", scope_user_id: ME, scope: { project_ids: [P], plan_ids: [] } });
    expect(roles[0].team_id).toBeUndefined();
    expect((await db.get(S1 as any)).team_id).toBe(TEAM);
    expect((await performApplyDecision(ctxOf(db), ME as any, "sd-90", { provision: false })).status).toBe("skipped");
  });

  // A role that owns a project's line (line-profile.md LP7): the person's
  // answer sets the workflow it runs and its cards cap, logged as a line change.
  test("a role proposal's line and cards cap land on the created role", async () => {
    const db = fixtures({
      session_decisions: [proposalDecision("sd_l", "sd-20", { kind: "role", name: "Line lead", handle: "codecast-line", scope: { projects: ["pr-1"] }, caps: { hands_per_day: 6, cards: 3 }, line: "feature" }, { status: "answered", answer_index: 0 })],
    });
    const applied = await performApplyDecision(ctxOf(db), ME as any, "sd-20", { provision: false });
    expect(applied).toMatchObject({ status: "applied", role: { handle: "codecast-line" } });
    const role = await db.query("org_roles").withIndex("by_short_id", (q: any) => q.eq("short_id", applied.role!.short_id)).first();
    expect(role).toMatchObject({ line_workflow_slug: "feature", caps: { hands_per_day: 6, cards: 3 } });
    const history = await db.query("org_role_history").collect();
    expect(history.some((h: any) => h.field === "line_workflow_slug" && h.new_value === "feature")).toBe(true);
  });

  // The card's switch is what the person approved: a hire starts work on its
  // own unless the card turned that off, and the off they approved holds.
  test("a role proposal's Starts work on its own switch lands on the created role", async () => {
    const db = fixtures({
      session_decisions: [
        proposalDecision("sd_on", "sd-30", { kind: "role", name: "Market lead", handle: "market", scope: { projects: ["pr-1"] } }, { status: "answered", answer_index: 0 }),
        proposalDecision("sd_off", "sd-31", { kind: "role", name: "Quiet lead", handle: "quiet", scope: { projects: ["pr-1"] }, trust: "understand" }, { status: "answered", answer_index: 0 }),
      ],
    });
    await performApplyDecision(ctxOf(db), ME as any, "sd-30", { provision: false });
    await performApplyDecision(ctxOf(db), ME as any, "sd-31", { provision: false });
    const roles = await db.query("org_roles").collect();
    expect(roles.find((r: any) => r.handle === "market")?.trust).toBe("direct");
    expect(roles.find((r: any) => r.handle === "quiet")?.trust).toBe("understand");
  });

  test("creates the accepted roles with scope, parent and charter, folds change text in, skips the rest, and is idempotent", async () => {
    const db = fixtures({
      session_decisions: [
        proposalDecision("sd_a", "sd-10", { kind: "role", name: "Head of Growth", handle: "growth", scope: { projects: ["pr-1"] }, charter: "Owns growth.", caps: { wakes_per_day: 12 } }, { status: "answered", answer_index: 0 }),
        proposalDecision("sd_b", "sd-11", { kind: "role", name: "Landing lead", handle: "landing", scope: { plans: ["pl-1"] }, reports_to: "@growth" }, { status: "answered", answer_index: 1, answer_text: "Report weekly, not daily." }),
        proposalDecision("sd_c", "sd-12", { kind: "role", name: "Billing lead", handle: "billing", scope: { projects: ["Billing"] } }, { status: "answered", answer_index: 2 }),
        proposalDecision("sd_d", "sd-13", { kind: "role", name: "Ops", handle: "ops" }, { status: "pending" }),
      ],
    });
    const ctx = ctxOf(db);
    const a = await performApplyDecision(ctx, ME as any, "sd-10", { provision: false });
    expect(a).toMatchObject({ status: "applied", role: { handle: "growth", short_id: "or-1" } });
    const growth = await db.get("org_roles_1" as any) ?? (await db.query("org_roles").withIndex("by_short_id", (q: any) => q.eq("short_id", "or-1")).first());
    expect({ ...growth, charter: await charterText(db, growth) }).toMatchObject({ name: "Head of Growth", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, charter: "Owns growth.", caps: { wakes_per_day: 12 } });

    const b = await performApplyDecision(ctx, ME as any, "sd-11", { provision: false });
    expect(b).toMatchObject({ status: "applied", role: { handle: "landing" } });
    const landing = await db.query("org_roles").withIndex("by_short_id", (q: any) => q.eq("short_id", "or-2")).first();
    expect(landing.reports_to).toEqual({ kind: "role", role_id: growth._id });
    expect(landing.scope).toEqual({ project_ids: [], plan_ids: [PLAN] });
    expect(await charterText(db, landing)).toContain("Report weekly, not daily.");

    expect(await performApplyDecision(ctx, ME as any, "sd-12", { provision: false })).toMatchObject({ status: "skipped" });
    expect(await performApplyDecision(ctx, ME as any, "sd-13", { provision: false })).toMatchObject({ status: "unanswered" });
    expect((await db.get("sd_a" as any)).applied_at).toBeGreaterThan(0);
    expect((await db.get("sd_c" as any)).applied_at).toBeGreaterThan(0);
    expect((await db.get("sd_d" as any)).applied_at).toBeUndefined();

    // Second run: nothing created twice.
    expect(await performApplyDecision(ctx, ME as any, "sd-10", { provision: false })).toMatchObject({ status: "skipped", note: expect.stringContaining("already applied") });
    const roles = await db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", TEAM)).collect();
    expect(roles.map((r: any) => r.handle).sort()).toEqual(["growth", "landing"]);
  });

  test("a handle the person already gave a role by hand is refused, never adopted", async () => {
    const db = fixtures({
      org_roles: [
        { _id: "org_roles_hand", short_id: "or-3", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth (mine)", handle: "growth", scope: { project_ids: [Q], plan_ids: [] }, reports_to: { kind: "user", user_id: MATE }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      ],
      session_decisions: [
        proposalDecision("sd_a", "sd-40", { kind: "role", name: "Head of Growth", handle: "growth", scope: { projects: ["pr-1"] }, charter: "Owns growth.", caps: { wakes_per_day: 12 } }, { status: "answered", answer_index: 0 }),
      ],
    });
    await giveCharter(db, "org_roles_hand", "My own words.");
    const ctx = ctxOf(db);
    const r = await performApplyDecision(ctx, ME as any, "sd-40", { provision: false });
    // Read the message once: bun's toMatchObject with an asymmetric matcher
    // writes the matcher back into the received object.
    const message = r.status === "error" ? r.error : "";
    expect(r.status).toBe("error");
    expect(message).toContain("@growth is already or-3 (Growth (mine))");
    expect(message).toContain("pick another handle, or skip");
    // The hand made role is untouched: scope, parent, charter and caps.
    const hand = await db.get("org_roles_hand" as any);
    expect({ ...hand, charter: await charterText(db, hand) }).toMatchObject({ scope: { project_ids: [Q], plan_ids: [] }, reports_to: { kind: "user", user_id: MATE }, charter: "My own words." });
    expect(hand.caps).toBeUndefined();
    // Not stamped: answering with a new handle makes the same decision apply.
    expect((await db.get("sd_a" as any)).applied_at).toBeUndefined();
    const roles = await db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", TEAM)).collect();
    expect(roles.length).toBe(1);
  });

  test("an answer that is not a person's (a delegated role, a policy default) does not apply", async () => {
    const db = fixtures({
      session_decisions: [
        { ...proposalDecision("sd_r", "sd-50", { kind: "role", name: "X", handle: "xx" }, { status: "answered", answer_index: 0 }), answered_by: { kind: "role", id: "org_roles_9" } },
        { ...proposalDecision("sd_p", "sd-51", { kind: "role", name: "Y", handle: "yy" }, { status: "answered", answer_index: 0 }), answered_by: { kind: "policy", id: "stack:x" } },
      ],
    });
    const ctx = ctxOf(db);
    expect(await performApplyDecision(ctx, ME as any, "sd-50", { provision: false })).toMatchObject({ status: "error", error: expect.stringContaining("only when a person answered it (answered by role)") });
    expect(await performApplyDecision(ctx, ME as any, "sd-51", { provision: false })).toMatchObject({ status: "error", error: expect.stringContaining("answered by policy") });
    expect(await db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", TEAM)).collect()).toEqual([]);
  });

  test("a decision without a proposal block, or applied by a plain member, is refused as a value", async () => {
    const db = fixtures({
      session_decisions: [
        { _id: "sd_p", conversation_id: S1, session_id: "s1", user_id: ME, short_id: "sd-20", question: "Plain?", context_md: "no block", options: [{ label: "a" }, { label: "b" }, { label: "c" }], blocking: true, status: "answered", answer_index: 0, stack_id: STACK, created_at: NOW },
        proposalDecision("sd_q", "sd-21", { kind: "role", name: "X", handle: "xx" }, { status: "answered", answer_index: 0 }),
      ],
    });
    const ctx = ctxOf(db);
    expect(await performApplyDecision(ctx, ME as any, "sd-20")).toMatchObject({ status: "error", error: expect.stringContaining("no org proposal") });
    expect(await performApplyDecision(ctx, MATE as any, "sd-21")).toMatchObject({ status: "error", error: expect.stringContaining("owner or a team admin") });
    expect(await performApplyDecision(ctx, ME as any, "sd-99")).toMatchObject({ status: "error" });
  });

  test("update mode proposals: projects, move and retire", async () => {
    const db = fixtures({
      org_roles: [
        { _id: "org_roles_1", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Growth lead", handle: "growth", scope: { project_ids: [P], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
        { _id: "org_roles_2", short_id: "or-2", scope_type: "team", team_id: TEAM, host_user_id: ME, name: "Old", handle: "old", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, status: "active", created_by: ME, created_at: 1, updated_at: 1 },
      ],
      session_decisions: [
        proposalDecision("sd_a", "sd-30", { kind: "projects", changes: [{ op: "create", title: "Platform", description: "Shared infra", project_path: "/repo/platform" }] }, { status: "answered", answer_index: 0 }),
        proposalDecision("sd_b", "sd-31", { kind: "move", handle: "growth", scope_add: ["pr-2"], reports_to: "Mate" }, { status: "answered", answer_index: 0 }),
        proposalDecision("sd_c", "sd-32", { kind: "retire", handle: "@old" }, { status: "answered", answer_index: 0 }),
      ],
    });
    const ctx = ctxOf(db);
    expect(await performApplyDecision(ctx, ME as any, "sd-30")).toMatchObject({ status: "applied", note: expect.stringContaining('created project "Platform"') });
    const platform = (await db.query("projects").withIndex("by_workspace", (q: any) => q.eq("workspace", WS)).collect()).find((p: any) => p.title === "Platform");
    expect(platform).toMatchObject({ team_id: TEAM, workspace: WS, status: "active", project_path: "/repo/platform" });
    // Re-applying after the stamp is a skip; an unstamped identical create finds the project and does not twin it.
    await db.patch("sd_a" as any, { applied_at: undefined, applied_note: undefined });
    expect(await performApplyDecision(ctx, ME as any, "sd-30")).toMatchObject({ status: "applied", note: expect.stringContaining("already exists") });

    expect(await performApplyDecision(ctx, ME as any, "sd-31")).toMatchObject({ status: "applied" });
    const growth = await db.get("org_roles_1" as any);
    expect(growth.scope.project_ids.map(String).sort()).toEqual([P, Q].sort());
    expect(growth.reports_to).toEqual({ kind: "user", user_id: MATE });

    expect(await performApplyDecision(ctx, ME as any, "sd-32")).toMatchObject({ status: "applied", note: expect.stringContaining("retired @old") });
    expect((await db.get("org_roles_2" as any)).status).toBe("retired");
  });
});
