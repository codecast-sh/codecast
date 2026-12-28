import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { linkReaderFor } from "./lib/access";
import { claimTaskOwnership } from "./lib/taskOwner";
import { computeProjectContext } from "./projectContext";
import { deployLine, queueCommitOf, queueReaderFor } from "./deployTargetsState";
import { shapeView } from "./deploysView";
import { roleCardOf } from "./lib/roleRouteUp";
import { readProposal } from "./orgProposals";

// A row a teammate may read links to a task, a plan, a project or a session they may not. Every read of the row that
// says something about the link is made here twice: as its owner, who is told the name, and as the teammate, who is not.
// Every private row's title carries SECRET and every shared one OPEN, so one read checks both ways.

const REPO = "acme/app";
const SHA = "a".repeat(40);

async function seed() {
  const t = convexTest(schema, allModules);
  const s = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const now = Date.now();
    const at = { created_at: now, updated_at: now };
    const [ada, bo] = [await db.insert("users", { name: "Ada" }), await db.insert("users", { name: "Bo" })];
    const team = await db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    for (const [u, token] of [[ada, "tok-ada"], [bo, "tok-bo"]]) {
      await db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now - 1000, visibility: "full" });
      await db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 });
    }
    const shared = { user_id: ada, team_id: team, workspace: `team:${team}` };
    const kept = { user_id: ada, team_id: team, workspace: `user:${ada}` };
    const session = (title: string, extra: Record<string, unknown> = {}) => db.insert("conversations", {
      user_id: ada, team_id: team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: title, title,
      started_at: now, updated_at: now, message_count: 1, status: "active", ...extra,
    });
    const hidden = { is_private: true, team_visibility: "private" };
    const openSession = await session("OPEN session", { short_id: "jxopen1" });
    const secretSession = await session("SECRET session", { short_id: "jxhide1", ...hidden });
    await session("OPEN station", { short_id: "jxstat1", ...hidden });
    const task = (title: string, short_id: string, own: object, extra: Record<string, unknown> = {}) => db.insert("tasks", {
      ...own, short_id, title, status: "in_progress", task_type: "task", priority: "medium", source: "human", ...at, ...extra,
    });
    const project = await db.insert("projects", { ...shared, short_id: "pr-1", title: "OPEN project", status: "active", default_session_id: secretSession, ...at });
    const secretProject = await db.insert("projects", { ...kept, short_id: "pr-2", title: "SECRET project", status: "active", ...at });
    const plan = (title: string, short_id: string, own: object) => db.insert("plans", { ...own, short_id, title, status: "active", source: "agent", ...at });
    const [openPlan, secretPlan] = [await plan("OPEN plan", "pl-1", shared), await plan("SECRET plan", "pl-2", kept)];
    const secretTask = await task("SECRET task", "ct-90", kept, { created_from_conversation: secretSession });
    const openTask = await task("OPEN task", "ct-10", shared, { parent_id: secretTask });
    const openChild = await task("OPEN child", "ct-11", shared, { parent_id: openTask });
    const secretChild = await task("SECRET child", "ct-91", kept, { parent_id: openTask });
    await task("SECRET grandchild", "ct-92", kept, { parent_id: openChild });
    const run = await db.insert("workflow_runs", {
      ...shared, task_id: secretTask, plan_id: secretPlan, workflow_name: "change", status: "running", current_node_id: "build",
      node_statuses: [{ node_id: "build", status: "running", session_id: "jxstat1" }], spawner_conversation_id: secretSession, ...at,
    });
    const carries = [{ task_id: secretTask, how: "sent" }, { task_id: openTask, how: "sent" }];
    const deploy = await db.insert("deploys", {
      ...shared, short_id: "dp-1", target: "web", repository: REPO, sha: SHA, status: "live", trigger: "person", source: "line", event_ids: [], carries, live_at: now, ...at,
    });
    const commit = await db.insert("commits", {
      user_id: ada, team_id: team, sha: SHA, repository: REPO, message: "Ship it", author_name: "Ada", author_email: "a@example.com",
      timestamp: now, main_at: now, files_changed: 0, insertions: 0, deletions: 0, task_ids: [secretTask, openTask],
    });
    const signal = (short_id: string, task_id: unknown) => db.insert("signals", {
      ...shared, short_id, source: "judge", kind: "bug", fingerprint: short_id, title: `OPEN finding ${short_id}`, observed_at: now, created_at: now, attach: "new", task_id,
    });
    for (const [id, on] of [["sg-1", secretTask], ["sg-2", openTask]] as const) await signal(id, on);
    const doc = await db.insert("docs", {
      ...shared, title: "OPEN doc", content: "body", doc_type: "note", source: "human", conversation_id: secretSession, related_conversation_ids: [secretSession, openSession], labels: ["paint"], ...at,
    });
    for (const [conversation_id, summary] of [[secretSession, "SECRET summary"], [openSession, "OPEN summary"]] as const) {
      await db.insert("session_insights", { conversation_id, actor_user_id: ada, team_id: team, source: "idle", generated_at: now, summary, outcome_type: "progress", themes: ["paint"] });
    }
    const other = await session("SECRET other", { short_id: "jxhide2", ...hidden });
    await db.insert("session_insights", { conversation_id: other, actor_user_id: ada, team_id: team, source: "idle", generated_at: now, summary: "SECRET nearby", outcome_type: "progress", themes: ["paint"] });
    await db.insert("agent_tasks", {
      user_id: ada, short_id: "tr-1", title: "OPEN check", prompt: "Check", originating_conversation_id: openSession, created_by_conversation_id: secretSession, last_run_conversation_id: secretSession,
      schedule_type: "recurring", interval_ms: 86_400_000, mode: "apply", status: "scheduled", run_at: now + 60_000, retry_count: 0, max_retries: 3, run_count: 0, created_at: 1,
    });
    await db.insert("pull_requests", {
      repository: REPO, number: 7, team_id: team, author_github_username: "ada", title: "OPEN pull request", state: "open", shepherd_conversation_id: secretSession, shepherd_enabled: true, ...at,
    });
    const role = await db.insert("org_roles", {
      short_id: "or-1", scope_type: "team", team_id: team, host_user_id: ada, name: "Painter", handle: "paint", scope: { project_ids: [project, secretProject], plan_ids: [openPlan, secretPlan] },
      reports_to: { kind: "user", user_id: ada }, status: "active", created_by: ada, ...at,
    });
    await db.insert("org_proposals", {
      short_id: "op-1", team_id: team, author: { kind: "session", id: String(secretSession) }, created_by: ada, title: "OPEN proposal", summary_md: "", status: "open", ...at,
    });
    return { ada, bo, team, project, openTask, openChild, secretChild, secretTask, openSession, secretSession, run, deploy, commit, doc, role };
  });
  return { ...s, t };
}

type World = Awaited<ReturnType<typeof seed>>;
type Reader = { id: any; token: string; as: any };

/** Every read, by the place it answers. `names` is what its owner is told of the private row. */
const READS: Array<{ place: string; names: string; open?: string; read: (s: World, who: Reader) => Promise<unknown> }> = [
  { place: "a task's own read names its parent", names: "SECRET task", open: "OPEN child", read: (s, w) => s.t.query(api.tasks.get, { api_token: w.token, short_id: "ct-10" }) },
  { place: "a task's own read names its parts", names: "SECRET child", open: "OPEN child", read: (s, w) => s.t.query(api.tasks.get, { api_token: w.token, short_id: "ct-10" }) },
  { place: "a task's context names its parts, two levels down", names: "SECRET grandchild", open: "OPEN child", read: (s, w) => s.t.query(api.tasks.context, { api_token: w.token, short_id: "ct-10" }) },
  { place: "a run names its task", names: "SECRET task", open: "OPEN station", read: (s, w) => w.as.query(api.workflow_runs.get, { id: s.run }) },
  // A station's session is the run's record (lineWorkspace.stationInput): whoever reads the run reads it, private or not.
  { place: "a run names its plan", names: "pl-2", open: "OPEN station", read: (s, w) => w.as.query(api.workflow_runs.get, { id: s.run }) },
  { place: "a run read by its id", names: "SECRET task", read: (s, w) => w.as.query(api.workflow_runs.byIds, { ids: [String(s.run)] }) },
  { place: "a team's run list", names: "SECRET task", read: (s, w) => w.as.query(api.workflow_runs.listRuns, { team_id: s.team }) },
  { place: "a deploy names the tasks it carries", names: "SECRET task", open: "OPEN task", read: (s, w) => s.t.run(async (ctx) => shapeView(ctx, (await ctx.db.get(s.deploy)) as any, linkReaderFor(ctx, w.id))) },
  {
    place: "a target's deploy line names its tasks", names: "SECRET task", open: "OPEN task",
    read: (s, w) => s.t.run(async (ctx) => deployLine(ctx, (await ctx.db.get(s.deploy)) as any, { conv: new Map(), task: new Map() }, null, await queueReaderFor(ctx, w.id, s.team))),
  },
  {
    place: "a waiting commit names its tasks", names: "SECRET task", open: "OPEN task",
    read: (s, w) => s.t.run(async (ctx) => queueCommitOf(ctx, `team:${s.team}`, (await ctx.db.get(s.commit)) as any, new Map(), new Map(), await queueReaderFor(ctx, w.id, s.team))),
  },
  { place: "a finding names its problem", names: "SECRET task", open: "OPEN task", read: (s, w) => s.t.query(api.signals.listForCli, { api_token: w.token, workspace: "team", team_id: s.team } as any) },
  { place: "a doc shows its own session", names: "SECRET session", open: "OPEN session", read: (s, w) => w.as.query(api.taskMining.webGetDocDetail, { id: String(s.doc) }) },
  { place: "a doc shows sessions near it", names: "SECRET nearby", open: "OPEN summary", read: (s, w) => w.as.query(api.taskMining.webGetDocDetail, { id: String(s.doc) }) },
  { place: "a trigger names its sessions", names: "SECRET session", open: "OPEN session", read: (_s, w) => w.as.query(api.agentTasks.webGet, { short_id: "tr-1" }) },
  { place: "a project names its main session", names: "SECRET session", open: "OPEN project", read: (s, w) => s.t.run(async (ctx) => computeProjectContext(ctx, w.id, (await ctx.db.get(s.project)) as any, null)) },
  { place: "a pull request names the session looking after it", names: "SECRET session", open: "OPEN pull request", read: (s, w) => s.t.query(api.prCli.show, { api_token: w.token, repository: REPO, number: 7 }) },
  { place: "a role's card names its plans", names: "SECRET plan", open: "OPEN plan", read: (s, w) => w.as.query(api.org.roleCard, { role_id: String(s.role) }) },
  { place: "a role's card names its projects", names: "SECRET project", open: "OPEN project", read: (s, w) => w.as.query(api.org.roleCard, { role_id: String(s.role) }) },
  { place: "the card a session under a role reads", names: "SECRET plan", open: "OPEN plan", read: (s, w) => s.t.run((ctx) => roleCardOf(ctx as any, s.role, w.id)) },
  { place: "a proposal names the session that wrote it", names: "SECRET session", open: "OPEN proposal", read: (s, w) => s.t.run((ctx) => readProposal(ctx as any, w.id, "op-1")) },
];

for (const { place, names, open, read } of READS) {
  test(`${place}, only to someone who may read it`, async () => {
    const s = await seed();
    const as = (id: any) => s.t.withIdentity({ subject: String(id) });
    const mine = JSON.stringify(await read(s, { id: s.ada, token: "tok-ada", as: as(s.ada) }));
    expect(mine).toContain(names);
    const theirs = JSON.stringify(await read(s, { id: s.bo, token: "tok-bo", as: as(s.bo) }));
    // The teammate does read the row itself, and nothing private through it.
    expect(theirs?.length ?? 0).toBeGreaterThan(4);
    if (open) expect(theirs).toContain(open);
    expect(theirs).not.toContain("SECRET");
    expect(theirs).not.toContain(names);
  });
}

test("someone given one task of another person's reads that task, and neither its parent nor its parts", async () => {
  const s = await seed();
  await s.t.run(async (ctx) => {
    const db = ctx.db as any;
    const own = { user_id: s.ada, workspace: `user:${s.ada}`, status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1 };
    const given = await db.insert("tasks", { ...own, short_id: "ct-20", title: "OPEN given", assignee: String(s.bo), parent_id: s.secretTask });
    await db.insert("tasks", { ...own, short_id: "ct-93", title: "SECRET part", parent_id: given });
  });
  for (const read of [api.tasks.get, api.tasks.context]) {
    const as = async (api_token: string) => JSON.stringify(await s.t.query(read as any, { api_token, short_id: "ct-20" }));
    const mine = await as("tok-ada");
    expect(mine).toContain("SECRET task");
    expect(mine).toContain("SECRET part");
    const theirs = await as("tok-bo");
    expect(theirs).toContain("OPEN given");
    expect(theirs).not.toContain("SECRET");
  }
});

test("a run on the Shipping column says what its task waits for only to someone who may read that task, and names a blocker only to someone who may read it", async () => {
  const s = await seed();
  const { hidden, given } = await s.t.run(async (ctx) => {
    const db = ctx.db as any;
    const now = Date.now();
    const at = { created_at: now, updated_at: now };
    const kept = { user_id: s.ada, workspace: `user:${s.ada}`, status: "open", task_type: "task", priority: "medium", source: "human", ...at };
    await db.insert("tasks", { ...kept, short_id: "ct-94", title: "SECRET blocker" });
    const waits = (note: string) => ({ blocked_by: ["ct-94"], waits: [{ kind: "time", at: now + 86_400_000, created_at: now, note }] });
    const change = await db.insert("workflows", { user_id: s.ada, workspace: `team:${s.team}`, name: "change", slug: "change", source: 'digraph change { graph [kind="line", takes="branch"] }', nodes: [], edges: [], ...at });
    const run = (task_id: unknown) => db.insert("workflow_runs", { user_id: s.ada, team_id: s.team, workspace: `team:${s.team}`, workflow_id: change, task_id, status: "running", node_statuses: [], ...at });
    return {
      hidden: await run(await db.insert("tasks", { ...kept, short_id: "ct-95", title: "SECRET held", ...waits("SECRET note") })),
      given: await run(await db.insert("tasks", { ...kept, short_id: "ct-21", title: "OPEN given", assignee: String(s.bo), ...waits("OPEN note") })),
    };
  });
  const holds = async (who: any) => {
    const { runs } = await s.t.withIdentity({ subject: String(who) }).query(api.workflow_runs.shippingRuns, { team_id: s.team });
    const of = (id: unknown) => runs.find((r: any) => r._id === id)!.holds!.map((h: any) => (h.kind === "task" ? [h.ref, h.title] : h.note));
    return { hidden: of(hidden), given: of(given), text: JSON.stringify(runs) };
  };
  const mine = await holds(s.ada);
  expect(mine.hidden).toEqual([["ct-94", "SECRET blocker"], "SECRET note"]);
  expect(mine.given).toEqual([["ct-94", "SECRET blocker"], "OPEN note"]);
  const theirs = await holds(s.bo);
  expect(theirs.hidden).toEqual([]);
  expect(theirs.given).toEqual([["ct-94", null], "OPEN note"]);
  expect(theirs.text).not.toContain("SECRET");
});

test("taking a task names the sessions it is taken from by id, and by title only to someone who may read them", async () => {
  const s = await seed();
  await s.t.run(async (ctx) => {
    const db = ctx.db as any;
    const bos = await db.get(await db.insert("conversations", { user_id: s.bo, agent_type: "claude_code", session_id: "bo", title: "Bo's", started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" }));
    const task = await db.get(s.openTask);
    await db.patch(s.secretSession, { active_task_id: s.openTask });
    const refused = await claimTaskOwnership(ctx, bos, task, { take: false }).then(() => "", (e: Error) => e.message);
    expect(refused).toContain("jxhide1");
    expect(refused).not.toContain("SECRET");
    const toOwner = await claimTaskOwnership(ctx, bos, task, { take: false, viewer: s.ada }).then(() => "", (e: Error) => e.message);
    expect(toOwner).toContain("SECRET session");
    expect((await claimTaskOwnership(ctx, bos, task, { take: true })).released).toMatchObject([{ short_id: "jxhide1", title: null }]);
  });
});
