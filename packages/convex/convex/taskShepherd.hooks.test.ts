// The writes that tell the shepherd: each real path (a web comment, a tracker comment and its echo, a field change,
// a close and a reopen, a blocker finishing) reaches `note`, and the ones that must not wake it do not.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, shepherdRow, taskShepherdApi, type ShepherdWorld } from "./taskShepherd.testkit";
import { api, internal } from "./_generated/api";
import { normalizeLinearIssue } from "./lib/issueMapping";
import { upsertComment } from "./lib/issueComments";
import { onUnblocked } from "./taskWaits";

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}

/** Let the `note` a write scheduled run. */
async function settle(w: ShepherdWorld) {
  await new Promise((r) => setTimeout(r, 20));
  await w.t.finishInProgressScheduledFunctions();
}
const waits = async (w: ShepherdWorld) => ((await shepherdRow(w)).waits ?? []) as Array<{ reason: string; detail?: string }>;
const reasons = async (w: ShepherdWorld) => (await waits(w)).map((x) => x.reason);
const update = (w: ShepherdWorld, user: string, args: Record<string, unknown>) => w.as(user).mutation(api.tasks.webUpdate, { short_id: "ct-1", ...args } as any);

describe("a comment written in codecast", () => {
  test("a teammate's comment from the web waits, the owner's own does not", async () => {
    const w = await shepherded();
    await w.as(w.ids.owner).mutation(api.tasks.webAddComment, { short_id: "ct-1", text: "my own note" });
    await settle(w);
    expect(await waits(w)).toEqual([]);
    await w.as(w.ids.mate).mutation(api.tasks.webAddComment, { short_id: "ct-1", text: "Use queue B" });
    await settle(w);
    expect(await waits(w)).toMatchObject([{ reason: "comment", detail: "Bo" }]);
  });
});

describe("a comment from a tracker", () => {
  const github = (id: string, role: string, extra: Record<string, unknown> = {}) => ({ provider: "github", id, issue_id: "i1", body: `from ${id}`, author: "octo", author_login: "octo", author_id: "501", author_bot: false, author_role: role, created_at: Date.now() + 5, ...extra }) as any;
  const owned = async (w: ShepherdWorld) => w.t.run((ctx: any) => ctx.db.patch(w.ids.owner, { github_username: "ada-gh" }));

  test("a collaborator's comment waits, a stranger's is kept, and neither is told twice", async () => {
    const w = await shepherded();
    await owned(w);
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c1", "COLLABORATOR")));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c2", "NONE", { author: "rando", author_login: "rando", author_id: "502" })));
    await settle(w);
    expect(await reasons(w)).toEqual(["comment"]);
    // The same delivery again (a webhook retry) adds nothing.
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c1", "COLLABORATOR")));
    await settle(w);
    expect((await waits(w)).length).toBe(1);
  });

  test("an echo of a comment codecast pushed wakes nothing, and no account is learned from it", async () => {
    const w = await shepherded();
    await owned(w);
    // The owner's session wrote it in codecast; GitHub shows it back as written by the pushing account.
    await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: w.ids.task, author: "Ada", author_user_id: w.ids.owner, text: "Which queue?", comment_type: "note", created_at: Date.now() + 1 }));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c3", "COLLABORATOR", { body: "Which queue?", author_id: "777", author_login: "codecast-pusher" })));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect(await shepherdRow(w)).not.toHaveProperty("own_ids");
    // The pushing account may be a teammate's connection: its next comment follows the normal rule (a collaborator wakes).
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c4", "COLLABORATOR", { body: "pushed again", author_id: "777", author_login: "codecast-pusher" })));
    await settle(w);
    expect(await reasons(w)).toEqual(["comment"]);
  });

  test("a Linear comment first seen without an email is judged again when it comes back with one", async () => {
    const w = await shepherded();
    const linear = (extra: Record<string, unknown> = {}) => ({ provider: "linear", id: "lc1", issue_id: "i1", body: "from Bo", author: "Bo", author_id: "lu_1", author_bot: false, created_at: Date.now() + 5, ...extra }) as any;
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear()));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).kept).toMatchObject([{ why: "unnamed", where: "linear", who: "Bo" }]);
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear({ author_email: "bo@example.test" })));
    await settle(w);
    expect(await reasons(w)).toEqual(["comment"]);
    // It is judged now, so it is no longer kept.
    expect((await shepherdRow(w)).kept ?? []).toEqual([]);
  });

  test("a sighting that cannot change anything schedules nothing: only a comment still kept as unnamed is judged again", async () => {
    const w = await shepherded();
    const linear = (extra: Record<string, unknown> = {}) => ({ provider: "linear", id: "lc9", issue_id: "i1", body: "from Bo", author: "Bo", author_id: "lu_1", author_bot: false, author_email: "bo@example.test", created_at: Date.now() + 5, ...extra }) as any;
    const notes = async () => (await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => String(f.name).includes("taskShepherd")).length;
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear()));
    await settle(w);
    const after = await notes();
    expect(after).toBeGreaterThan(0);
    // The pull sees the same comment again with the same email, a wake already recorded: nothing to judge.
    for (let i = 0; i < 3; i++) await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear()));
    await settle(w);
    expect(await notes()).toBe(after);
    expect((await waits(w)).length).toBe(1);
  });

  test("a comment codecast pushed, whose id was already linked, wakes nothing and teaches nothing", async () => {
    const w = await shepherded();
    await owned(w);
    await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: w.ids.task, author: "Ada", author_user_id: w.ids.owner, text: "linked", comment_type: "note", created_at: Date.now() + 1, external: { provider: "github", id: "c5" } }));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c5", "COLLABORATOR", { body: "linked", author_id: "888" })));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect(await shepherdRow(w)).not.toHaveProperty("own_ids");
  });
});

describe("a change of the task", () => {
  test("a teammate's new title, description or assignee waits, one note each", async () => {
    const w = await shepherded();
    await update(w, w.ids.mate, { title: "Pick the right queue" });
    await update(w, w.ids.mate, { description: "Which of the two queues?" });
    await update(w, w.ids.mate, { assignee: String(w.ids.mate) });
    await settle(w);
    expect(await reasons(w)).toEqual(["edited", "edited", "assigned"]);
  });

  test("a label, a priority, or the owner's own edit wakes nothing", async () => {
    const w = await shepherded();
    await update(w, w.ids.mate, { labels: ["urgent"], priority: "high" });
    await update(w, w.ids.owner, { title: "My own title" });
    await settle(w);
    expect(await waits(w)).toEqual([]);
  });

  test("done releases it, a teammate's reopen brings it back and waits", async () => {
    const w = await shepherded();
    await update(w, w.ids.owner, { status: "done" });
    await settle(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    await update(w, w.ids.mate, { status: "open" });
    await settle(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: true });
    expect(await reasons(w)).toEqual(["reopened"]);
  });

  test("the last blocker finishing waits", async () => {
    const w = await shepherded();
    await w.t.run(async (ctx: any) => onUnblocked(ctx, await ctx.db.get(w.ids.task), "ct-9 is done"));
    await settle(w);
    expect(await reasons(w)).toContain("unblocked");
  });
});

describe("a change made in a tracker", () => {
  async function linked() {
    const w = await shepherdWorld();
    // A tracker's change is applied through the source that holds the issue, in the task's workspace.
    const source = await w.t.run(async (ctx: any) => {
      const project = await ctx.db.insert("projects", { user_id: w.ids.owner, team_id: w.ids.team, title: "Linear", short_id: "pr-1", status: "active", priority: "medium", created_at: 1, updated_at: 1 });
      return await ctx.db.insert("issue_sync_sources", { provider: "linear", kind: "linear_team", external_id: "tm", name: "LIN", project_id: project, user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: 1, updated_at: 1 });
    });
    sources.set(w, source);
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { external: { provider: "linear", id: "issue_uuid_1", identifier: "LIN-1", url: "https://linear.app/acme/issue/LIN-1/x", team_id: "tm", team_key: "LIN", source_id: source, remote_updated_at: 1000, synced_at: 1000 } }));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    return w;
  }
  const issue = (over: Record<string, unknown>, opts: Record<string, unknown> = {}) =>
    normalizeLinearIssue({ id: "issue_uuid_1", identifier: "LIN-1", number: 1, url: "https://linear.app/acme/issue/LIN-1/x", title: "Pick a queue", description: "Which queue?", priority: 0, state: { id: "s", name: "Todo", type: "unstarted" }, team: { id: "tm", key: "LIN" }, labels: [], createdAt: "2026-09-01T10:00:00.000Z", updatedAt: new Date(Date.now() + 60_000).toISOString(), ...over }, opts as any);
  const sources = new WeakMap<object, unknown>();
  const apply = (w: ShepherdWorld, i: unknown) => w.t.mutation((internal as any).issueSync.applyRemote, { source_id: sources.get(w), issue: i });

  test("a teammate's retitle wakes it, a named bot's does not, one that names nobody or only a name is kept", async () => {
    const w = await linked();
    await apply(w, issue({ title: "Renamed by a teammate" }, { actor: "Bo", actor_bot: false, actor_email: "bo@example.test" }));
    await settle(w);
    expect(await reasons(w)).toEqual(["edited"]);
    await apply(w, issue({ title: "Renamed by a bot", updatedAt: new Date(Date.now() + 120_000).toISOString() }, { actor: "Zap", actor_bot: true }));
    await settle(w);
    expect((await waits(w)).length).toBe(1);
    expect((await shepherdRow(w)).kept ?? []).toEqual([]);
    // The 15-minute reconcile and the pull name nobody: the change is kept, never a wake.
    await apply(w, issue({ description: "Said by nobody", updatedAt: new Date(Date.now() + 180_000).toISOString() }));
    await settle(w);
    // A Linear display name proves nothing about who it is, whatever it looks like.
    await apply(w, issue({ title: "By a name", updatedAt: new Date(Date.now() + 240_000).toISOString() }, { actor: "Ada", actor_bot: false }));
    await settle(w);
    expect(await reasons(w)).toEqual(["edited"]);
    // One entry per kind of change and tracker: the newer sighting says who.
    expect((await shepherdRow(w)).kept).toMatchObject([{ why: "unnamed", where: "linear", who: "Ada", reason: "edited", detail: "title and description" }]);
  });

  test("the owner's own edit from the tracker, by the address, wakes nothing and is not kept", async () => {
    const w = await linked();
    await apply(w, issue({ title: "My own title" }, { actor: "Ada", actor_bot: false, actor_email: "ada@example.test" }));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).kept ?? []).toEqual([]);
  });

  test("a label or a priority from the tracker wakes nothing", async () => {
    const w = await linked();
    await apply(w, issue({ priority: 1, labels: [{ id: "l", name: "bug" }] }, { actor: "Zoe" }));
    await settle(w);
    expect(await waits(w)).toEqual([]);
  });
});
