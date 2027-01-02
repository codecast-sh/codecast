import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

// What a session says about the sessions, the plan and the task it is linked to: in listConversations (the web's team feed
// and a person's own list), on its page, as an inbox row, and in the text an agent
// session is given about its work.

const HOUR = 60 * 60_000;
afterEach(() => void setSystemTime());

async function seed() {
  const t = convexTest(schema, allModules);
  const s = await t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string) => ctx.db.insert("users", { name } as any);
    const [ada, bo] = [await user("Ada"), await user("Bo")];
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    for (const u of [ada, bo]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now - 100 * HOUR, visibility: "full" } as any);
    const plan = (title: string, workspace: string) => ctx.db.insert("plans", {
      user_id: ada, team_id: team, workspace, short_id: `pl-${title}`, title, status: "active", source: "agent", created_at: now, updated_at: now,
    } as any);
    const [teamPlan, privatePlan] = [await plan("team plan", `team:${team}`), await plan("private plan", `user:${ada}`)];
    const task = (title: string, workspace: string) => ctx.db.insert("tasks", {
      user_id: ada, team_id: team, workspace, short_id: `ct-${title}`, title, status: "open", task_type: "task", priority: "medium", source: "human", created_at: now, updated_at: now,
    } as any);
    const [teamTask, privateTask] = [await task("team task", `team:${team}`), await task("private task", `user:${ada}`)];
    const session = (title: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ada, team_id: team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: title, title,
      started_at: now - 3 * HOUR, updated_at: now - HOUR, message_count: 1, status: "active", ...extra,
    } as any);
    const hidden = { is_private: true, team_visibility: "private" };
    const links = async (kind: string, extra: Record<string, unknown>) => {
      const [source, target, parent] = [await session(`${kind} source`, extra), await session(`${kind} target`, extra), await session(`${kind} parent`, extra)];
      return { handed_off_from_conversation_id: source, handed_off_to_conversation_id: target, parent_conversation_id: parent, parent_message_uuid: "plan-handoff" };
    };
    const toPrivate = await links("private", hidden);
    const toSummary = await links("summary", { team_visibility: "summary" });
    // A parent named only by one of its messages, and one named only as the spawner.
    const byMessage = await session("private by message", hidden);
    await ctx.db.insert("messages", { conversation_id: byMessage, message_uuid: "m-private", role: "assistant", content: "hi", timestamp: now } as any);
    const byMessageShared = await session("shared by message");
    await ctx.db.insert("messages", { conversation_id: byMessageShared, message_uuid: "m-shared", role: "assistant", content: "hi", timestamp: now } as any);
    const spawner = await session("private spawner", hidden);
    const rows = {
      toPrivate: await session("to private", { ...toPrivate, active_plan_id: privatePlan, plan_ids: [privatePlan, teamPlan], active_task_id: privateTask }),
      toSummary: await session("to summary", { ...toSummary, active_plan_id: teamPlan, active_task_id: teamTask }),
      byMessage: await session("by message", { parent_message_uuid: "m-private" }),
      byMessageShared: await session("by shared message", { parent_message_uuid: "m-shared" }),
      spawned: await session("spawned", { spawned_by_conversation_id: spawner }),
      summaryRow: await session("summary row", { team_visibility: "summary", active_plan_id: teamPlan }),
      // Bo's own session, linked to sessions Ada never shared.
      bosOwn: await session("bo's own", { user_id: bo, ...toPrivate, active_plan_id: privatePlan }),
    };
    return { ada, bo, team, teamPlan, privatePlan, teamTask, privateTask, toPrivate, byMessage, byMessageShared, spawner, rows };
  });
  const list = async (who: typeof s.ada, filter: "team" | "my", include_message_previews = true) => {
    const res: any = await t.withIdentity({ subject: who }).query(api.conversations.listConversations, {
      filter, include_message_previews, limit: 100, ...(filter === "team" ? { activeTeamId: s.team } : {}),
    });
    return { text: JSON.stringify(res), row: (id: unknown) => res.conversations.find((c: any) => String(c._id) === String(id)) };
  };
  return { ...s, t, list, as: (who: typeof s.ada) => t.withIdentity({ subject: who }) };
}

const titles = (row: any) => [row.handed_off_from_details?.title ?? null, row.handed_off_to_details?.title ?? null, row.parent_title];

test("a row names a linked session only to a reader who is shown it", async () => {
  const s = await seed();
  const theirs = await s.list(s.bo, "team");
  expect(titles(theirs.row(s.rows.toPrivate))).toEqual([null, null, null]);
  expect(String(theirs.row(s.rows.toPrivate).parent_conversation_id)).toBe(String(s.toPrivate.parent_conversation_id));
  expect(titles(theirs.row(s.rows.toSummary))).toEqual(["summary source", "summary target", "summary parent"]);
  for (const title of ["source", "target", "parent", "by message", "spawner"]) expect([title, theirs.text.includes(`"private ${title}"`)]).toEqual([title, false]);

  const mine = await s.list(s.ada, "team");
  expect(titles(mine.row(s.rows.toPrivate))).toEqual(["private source", "private target", "private parent"]);
  expect(titles((await s.list(s.ada, "my")).row(s.rows.toPrivate))).toEqual(["private source", "private target", "private parent"]);
});

test("a parent found through a message or the spawner is named only to a reader who is shown it", async () => {
  const s = await seed();
  const theirs = await s.list(s.bo, "team");
  expect(theirs.row(s.rows.byMessage)).toMatchObject({ parent_conversation_id: null, parent_title: null });
  expect(theirs.row(s.rows.spawned)).toMatchObject({ parent_conversation_id: null, parent_title: null, spawned_by_conversation_id: null });
  expect(theirs.row(s.rows.byMessageShared)).toMatchObject({ parent_conversation_id: s.byMessageShared, parent_title: "shared by message" });
  const mine = await s.list(s.ada, "team");
  expect(mine.row(s.rows.byMessage)).toMatchObject({ parent_conversation_id: s.byMessage, parent_title: "private by message" });
  expect(mine.row(s.rows.spawned)).toMatchObject({ parent_conversation_id: s.spawner, parent_title: "private spawner", spawned_by_conversation_id: s.spawner });
});

test("a person's own row linked to a session they are not shown", async () => {
  const s = await seed();
  const own = (await s.list(s.bo, "my")).row(s.rows.bosOwn);
  expect(titles(own)).toEqual([null, null, null]);
  expect(own).toMatchObject({ active_plan: null, active_plan_id: null });
});

test("a row names its plan only in full, and only a plan the reader may open", async () => {
  const s = await seed();
  for (const previews of [true, false]) {
    const theirs = await s.list(s.bo, "team", previews);
    // The same plan on a full row and on a summary row.
    expect(theirs.row(s.rows.toSummary)).toMatchObject({ active_plan: { title: "team plan" }, active_plan_id: s.teamPlan });
    expect(theirs.row(s.rows.summaryRow)).toMatchObject({ visibility_mode: "summary", active_plan: null, active_plan_id: null });
    expect(theirs.row(s.rows.toPrivate)).toMatchObject({ active_plan: null, active_plan_id: null });
    expect(theirs.text.includes("private plan")).toBe(false);
    expect((await s.list(s.ada, "team", previews)).row(s.rows.toPrivate)).toMatchObject({ active_plan: { title: "private plan" }, active_plan_id: s.privatePlan });
  }
});

test("a session's page names its plan and task only to a reader who may open them", async () => {
  const s = await seed();
  for (const page of [api.conversations.getConversation, api.conversations.getConversationWithMeta]) {
    const open = (who: typeof s.ada, id: any): Promise<any> => s.as(who).query(page as any, { conversation_id: id });
    const theirs = await open(s.bo, s.rows.toPrivate);
    expect(theirs).toMatchObject({ title: "to private", active_plan: null, active_task: null, plan_ids: [s.teamPlan] });
    for (const kept of ["private plan", "private task", String(s.privatePlan), String(s.privateTask)]) expect([kept, JSON.stringify(theirs).includes(kept)]).toEqual([kept, false]);
    const shared = { active_plan: { title: "team plan" }, active_plan_id: s.teamPlan, active_task: { title: "team task" }, active_task_id: s.teamTask };
    expect(await open(s.bo, s.rows.toSummary)).toMatchObject(shared);
    expect(await open(s.ada, s.rows.toPrivate)).toMatchObject({ active_plan: { title: "private plan" }, active_plan_id: s.privatePlan, active_task: { title: "private task" }, active_task_id: s.privateTask, plan_ids: [s.privatePlan, s.teamPlan] });
  }
  const open = async (who: typeof s.ada): Promise<any> => (await s.as(who).query(api.conversations.getConversationPublic, { conversation_id: s.rows.toPrivate })).conversation;
  const theirs = await open(s.bo);
  expect(theirs).toMatchObject({ title: "to private", plan_ids: [s.teamPlan] });
  for (const kept of [String(s.privatePlan), String(s.privateTask)]) expect([kept, JSON.stringify(theirs).includes(kept)]).toEqual([kept, false]);
  expect(await open(s.ada)).toMatchObject({ active_plan_id: s.privatePlan, active_task_id: s.privateTask, plan_ids: [s.privatePlan, s.teamPlan] });
});

test("an inbox row names its plan and task only to a reader who may open them", async () => {
  const s = await seed();
  const inbox = async (who: typeof s.ada) => {
    const res: any = await s.as(who).query(api.conversations.listTeamInboxSessions, { activeTeamId: s.team, show_all: true });
    return { text: JSON.stringify(res), row: (id: unknown) => res.sessions.find((r: any) => String(r._id) === String(id)) };
  };
  const theirs = await inbox(s.bo);
  expect(theirs.row(s.rows.toPrivate)).toMatchObject({ title: "to private" });
  for (const kept of ["private plan", "private task"]) expect([kept, theirs.text.includes(kept)]).toEqual([kept, false]);
  expect(theirs.row(s.rows.toSummary)).toMatchObject({ active_plan: { title: "team plan" }, active_task: { title: "team task" } });
  expect((await inbox(s.ada)).row(s.rows.toPrivate)).toMatchObject({ active_plan: { title: "private plan" }, active_task: { title: "private task" } });
});

test("a team board asked for again sends nothing until it changed", async () => {
  setSystemTime(new Date()); // one instant, so no epoch passes between two asks
  const s = await seed();
  for (const query of [api.conversations.listTeamInboxSessions, api.conversations.teamSessionsLiveness] as any[]) {
    const ask = (held?: string): Promise<any> => s.as(s.bo).query(query, { activeTeamId: s.team, held });
    const whole = await ask();
    expect(whole.sessions ?? whole.liveness).toBeDefined();
    expect(await ask(whole.digest)).toEqual({ same: true, digest: whole.digest, ...(whole.projection ? { epoch: whole.projection.epoch } : {}) });
    expect(await ask("another")).toEqual(whole);
  }
  const before: any = await s.as(s.bo).query(api.conversations.listTeamInboxSessions, { activeTeamId: s.team });
  await s.t.run((ctx) => ctx.db.patch(s.rows.toSummary, { title: "renamed" }));
  const after: any = await s.as(s.bo).query(api.conversations.listTeamInboxSessions, { activeTeamId: s.team, held: before.digest });
  expect(after.sessions.map((r: any) => r.title)).toContain("renamed");
});

test("a still board's overlay answers the same across a minute, and whole once time alone moved a row", async () => {
  const start = Math.floor(Date.now() / 60_000) * 60_000 + 50_000;
  setSystemTime(new Date(start));
  const s = await seed();
  // A turn that ended just now, whose wait on its person runs out by the clock.
  await s.t.run((ctx) => ctx.db.patch(s.rows.toSummary, { updated_at: start, last_message_role: "user", last_user_message_at: start } as any));
  const ask = (held?: string): Promise<any> => s.as(s.bo).query(api.conversations.teamSessionsLiveness, { activeTeamId: s.team, held });
  const whole = await ask();
  setSystemTime(new Date(start + 15_000));
  const next = await ask(whole.digest);
  expect(next).toEqual({ same: true, digest: whole.digest, epoch: whole.projection.epoch + 60_000 });
  setSystemTime(new Date(start + 2 * HOUR));
  const later = await ask(whole.digest);
  expect(later.digest).not.toBe(whole.digest);
  const placed = (answer: any) => Object.values(answer.liveness).map((r: any) => [r.bucket, r.work_state]);
  expect(placed(later)).not.toEqual(placed(whole));
});

test("the text about a session's work names its plan, that plan's tasks and its task's parent only to a reader who may open them", async () => {
  const s = await seed();
  const cwd = "/repo";
  const subtaskOf = await s.t.run(async (ctx) => {
    await ctx.db.patch(s.privatePlan, { goal: "private goal", task_ids: [s.privateTask] } as any);
    await ctx.db.patch(s.teamPlan, { task_ids: [s.teamTask, s.privateTask] } as any);
    for (const [who, token] of [[s.ada, "ada"], [s.bo, "bo"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: who, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any);
      await ctx.db.insert("directory_team_mappings", { user_id: who, path_prefix: cwd, team_id: s.team, auto_share: true, created_at: 1 } as any);
    }
    // A team subtask of Ada's own task, and the shared session that works on it.
    const { _id, _creationTime, ...task } = (await ctx.db.get(s.teamTask)) as any;
    const subtask = await ctx.db.insert("tasks", { ...task, short_id: "ct-sub", title: "team subtask", parent_id: s.privateTask, project_path: cwd });
    const { _id: _c, _creationTime: _t, ...session } = (await ctx.db.get(s.rows.toSummary)) as any;
    return ctx.db.insert("conversations", { ...session, session_id: "on subtask", title: "on subtask", active_plan_id: undefined, active_task_id: subtask });
  });
  const text = async (token: "ada" | "bo", id: unknown): Promise<string> => (await s.t.query(api.tasks.snippet, { api_token: token, conversation_id: String(id), project_path: cwd })).snippet;

  const theirs = await text("bo", s.rows.toPrivate);
  for (const kept of ["private plan", "private goal", "private task"]) expect([kept, theirs.includes(kept)]).toEqual([kept, false]);
  const own = await text("ada", s.rows.toPrivate);
  for (const shown of ["Active Plan: private plan", "Goal: private goal", "private task [open]"]) expect([shown, own.includes(shown)]).toEqual([shown, true]);

  const shared = await text("bo", s.rows.toSummary);
  expect(shared).toContain("Active Plan: team plan");
  expect(shared).toContain("team task [open]");
  expect(shared).not.toContain("private task");

  expect(await text("bo", subtaskOf)).toContain("Your task ct-sub: team subtask [open]");
  expect(await text("bo", subtaskOf)).not.toContain("subtask of");
  expect(await text("ada", subtaskOf)).toContain("subtask of ct-private task private task");
});
