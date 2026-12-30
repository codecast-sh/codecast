import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import schema from "./schema";
import { ANALYSIS_CAPS, computeAnalysisInputs, computeAnalysisWork } from "./orgInit";
import { GapLog, pagesInProcess, readRepoCommits } from "./orgInputPages";
import { readGoalSource, readSaid } from "./orgSaid";

// What the analyzer inputs say when a list was cut or a row changed between
// two of their queries (ct-121353): a role's idle clock, a call's words, the
// counts of what was left out.

const ME = "u".repeat(31) + "m";
const MATE = "u".repeat(31) + "t";
const TEAM = "teams_acme" as any;
const WS = `team:${TEAM}`;
const NOW = 1_800_000_000_000;
const H = 60 * 60 * 1000;
const D = 24 * H;
const P = "projects_p";
const Q = "projects_q";
const PLAN = "plans_pl1";

function fixtures(extra: Record<string, any[]> = {}) {
  const own = { user_id: ME, team_id: TEAM, workspace: WS, status: "active", created_at: 1 };
  return makeFakeDb({
    ...Object.fromEntries(Object.keys((schema as any).tables).map((name) => [name, []])),
    users: [{ _id: ME, name: "Me", email: "me@x.ai" }, { _id: MATE, name: "Mate", email: "mate@x.ai" }],
    teams: [{ _id: TEAM, name: "Acme", features: { chat: true, calls: true } }],
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    projects: [
      { _id: P, ...own, short_id: "pr-1", title: "Growth", updated_at: NOW - 10 * H },
      { _id: Q, ...own, short_id: "pr-2", title: "Billing", updated_at: NOW - 10 * H },
    ],
    plans: [{ _id: PLAN, ...own, project_id: P, short_id: "pl-1", title: "Launch", updated_at: NOW - 3 * H }],
    ...extra,
  });
}
const ctxOf = (db: any) => ({ db }) as any;
const goalAsk = async () => JSON.stringify({ goals: [] });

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
